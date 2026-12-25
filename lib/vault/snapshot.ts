import { createHash } from 'crypto'
import { Readable } from 'stream'
import { createGunzip } from 'zlib'
import { downloadArchive, getHeadCommit, VaultGitHubError, type VaultConnection } from './github'
import { readTar, TarError } from './tar'
import { prepareNote, type PreparedNote } from './text-search'

// The text of every note in a vault at its newest commit, held in memory for a
// short time so that a run of searches downloads the vault once.
//
// Isolation: every call first asks GitHub for the newest commit with the
// caller's own token, so a token that has lost access gets an error and never
// a saved copy. The key also includes a hash of the token, so two users never
// share an entry, even for the same repository. Nothing is written to disk.

export interface VaultSnapshot {
  commit: string
  notes: PreparedNote[]
}

const LIMITS = { maxUnpackedBytes: 500 * 1024 * 1024, maxKeptBytes: 64 * 1024 * 1024 }
const MAX_AGE_MS = 10 * 60 * 1000
const MAX_VAULTS = 3

interface Entry {
  commit: string
  usedAt: number
  snapshot: Promise<VaultSnapshot>
}

const cache = new Map<string, Entry>()

function keyOf(conn: VaultConnection): string {
  return createHash('sha256')
    .update(JSON.stringify([conn.owner.toLowerCase(), conn.repo.toLowerCase(), conn.branch, conn.token]))
    .digest('hex')
}

async function download(conn: VaultConnection, commit: string, wanted: (path: string) => boolean): Promise<VaultSnapshot> {
  const compressed = Readable.fromWeb(await downloadArchive(conn, commit) as Parameters<typeof Readable.fromWeb>[0])
  const unpacked = createGunzip()
  // pipe() does not pass a source error on, and an unheard one would crash the process.
  compressed.on('error', e => unpacked.destroy(e))
  compressed.pipe(unpacked)
  // GitHub puts everything under one folder named after the repository and commit.
  const inVault = (path: string) => path.slice(path.indexOf('/') + 1)
  try {
    const entries = await readTar(unpacked, path => wanted(inVault(path)), LIMITS)
    return { commit, notes: entries.map(e => prepareNote({ path: inVault(e.path), text: e.text })) }
  } catch (e) {
    if (e instanceof TarError) throw new VaultGitHubError(502, e.message)
    throw new VaultGitHubError(502, 'The vault could not be downloaded from GitHub.')
  } finally {
    compressed.destroy()
    unpacked.destroy()
  }
}

/** Every note `wanted` accepts, at the branch's newest commit. */
export async function getSnapshot(conn: VaultConnection, wanted: (path: string) => boolean): Promise<VaultSnapshot> {
  const commit = await getHeadCommit(conn)
  const now = Date.now()
  cache.forEach((entry, key) => {
    if (now - entry.usedAt > MAX_AGE_MS) cache.delete(key)
  })

  const key = keyOf(conn)
  const held = cache.get(key)
  if (held?.commit === commit) {
    held.usedAt = now
    return held.snapshot
  }

  const entry: Entry = { commit, usedAt: now, snapshot: download(conn, commit, wanted) }
  cache.delete(key)
  cache.set(key, entry)
  while (cache.size > MAX_VAULTS) {
    const oldest = Array.from(cache.entries()).sort((a, b) => a[1].usedAt - b[1].usedAt)[0][0]
    cache.delete(oldest)
  }
  try {
    return await entry.snapshot
  } catch (e) {
    if (cache.get(key) === entry) cache.delete(key) // Let the next search try again.
    throw e
  }
}
