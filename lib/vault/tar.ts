// Reads the files GitHub puts in a repository archive. Pure: no network and no
// disk. It understands what `git archive` writes: ustar headers, and pax
// headers for long or non-ASCII paths.

const BLOCK = 512

export interface TarEntry {
  /** Path as stored in the archive, including GitHub's top folder. */
  path: string
  text: string
}

export class TarError extends Error {}

export interface TarLimits {
  /** Most bytes the archive may unpack to, wanted files or not. */
  maxUnpackedBytes: number
  /** Most bytes of wanted files to keep. */
  maxKeptBytes: number
}

function cString(block: Buffer, start: number, length: number): string {
  const field = block.subarray(start, start + length)
  const end = field.indexOf(0)
  return field.subarray(0, end === -1 ? length : end).toString('utf8')
}

function entrySize(header: Buffer): number {
  const text = cString(header, 124, 12).trim()
  if (!/^[0-7]+$/.test(text)) throw new TarError('An entry in the archive has a size that cannot be read.')
  return parseInt(text, 8)
}

function checksumMatches(header: Buffer): boolean {
  let sum = 0
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 32 : header[i]
  return sum === parseInt(cString(header, 148, 8).trim(), 8)
}

/** The `path` record of a pax header, or null. Records are "<length> <key>=<value>\n", with the length in bytes. */
function paxPath(body: Buffer): string | null {
  let path: string | null = null
  let at = 0
  while (at < body.length) {
    const space = body.indexOf(32, at)
    const length = space === -1 ? NaN : Number(body.subarray(at, space).toString('latin1'))
    if (!Number.isInteger(length) || length <= space - at || at + length > body.length) {
      throw new TarError('A header in the archive cannot be read.')
    }
    const record = body.subarray(space + 1, at + length - 1).toString('utf8')
    if (record.startsWith('path=')) path = record.slice(5)
    at += length
  }
  return path
}

/** Collects the wanted regular files from a stream of unpacked tar bytes. */
export async function readTar(
  chunks: AsyncIterable<Buffer>,
  wanted: (path: string) => boolean,
  limits: TarLimits
): Promise<TarEntry[]> {
  const entries: TarEntry[] = []
  let unpacked = 0
  let kept = 0
  let finished = false

  let header: Buffer[] = []
  let headerBytes = 0
  let path = ''
  let nextPath: string | null = null
  let kind: 'file' | 'pax' | 'skip' = 'skip'
  let body: Buffer[] = []
  let bodyLeft = 0
  let paddingLeft = 0

  const endEntry = () => {
    if (kind === 'file') entries.push({ path, text: Buffer.concat(body).toString('utf8') })
    else if (kind === 'pax') nextPath = paxPath(Buffer.concat(body))
    kind = 'skip'
    body = []
  }

  for await (const chunk of chunks) {
    unpacked += chunk.length
    if (unpacked > limits.maxUnpackedBytes) throw new TarError('The vault is too large to search.')
    let at = 0
    while (at < chunk.length && !finished) {
      if (bodyLeft > 0) {
        const take = Math.min(bodyLeft, chunk.length - at)
        if (kind !== 'skip') body.push(chunk.subarray(at, at + take))
        at += take
        bodyLeft -= take
        if (bodyLeft === 0) endEntry()
        continue
      }
      if (paddingLeft > 0) {
        const take = Math.min(paddingLeft, chunk.length - at)
        at += take
        paddingLeft -= take
        continue
      }
      const take = Math.min(BLOCK - headerBytes, chunk.length - at)
      header.push(chunk.subarray(at, at + take))
      headerBytes += take
      at += take
      if (headerBytes < BLOCK) continue

      const block = Buffer.concat(header)
      header = []
      headerBytes = 0
      if (block.every(byte => byte === 0)) { finished = true; break }
      if (!checksumMatches(block)) throw new TarError('The archive is damaged.')

      const size = entrySize(block)
      const type = String.fromCharCode(block[156])
      bodyLeft = size
      paddingLeft = (BLOCK - (size % BLOCK)) % BLOCK
      if (type === 'x') {
        if (size > 1_000_000) throw new TarError('A header in the archive is too large.')
        kind = 'pax'
      } else if (type === 'g') {
        kind = 'skip' // Archive-wide header: the commit id, not a file.
      } else {
        const prefix = cString(block, 345, 155)
        const name = cString(block, 0, 100)
        path = nextPath ?? (prefix ? `${prefix}/${name}` : name)
        nextPath = null
        // Only regular files: links and folders have no text of their own.
        kind = (type === '0' || type === '\0') && wanted(path) ? 'file' : 'skip'
        if (kind === 'file') {
          kept += size
          if (kept > limits.maxKeptBytes) throw new TarError('The vault is too large to search.')
        }
      }
      if (size === 0) endEntry()
    }
  }
  if (!finished) throw new TarError('The archive ended early.')
  return entries
}
