// Rules for card attachments that need no database and no network: who owns a
// storage path, which files can be read as text, and what an upload may hold.

/** The private storage bucket, and the size limit the bucket enforces. */
export const BUCKET = 'attachments'

const CONTROL = /[\u0000-\u001f\u007f]/

/**
 * True when a storage path sits inside this user's folder.
 *
 * The service-role client skips the storage policies, and a user can write any
 * file_path into a row of their own, so the row's user_id proves nothing about
 * the file. The storage client puts the path into a web address without
 * encoding it, and an address resolves "..", its encoded forms, and a
 * backslash, so each of those has to be refused here.
 */
export function ownsPath(userId: string, path: string | null | undefined): boolean {
  if (!userId || !path || !path.startsWith(`${userId}/`) || CONTROL.test(path)) return false
  // Decode the dots only. A file may have a real percent sign in its name.
  const parts = path.replace(/%2e/gi, '.').split(/[\\/]|%2f|%5c/i)
  return parts.length > 1 && parts.every(p => p !== '' && p !== '.' && p !== '..')
}

const TEXT_TYPES: Record<string, string> = {
  txt: 'text/plain', log: 'text/plain', md: 'text/markdown', markdown: 'text/markdown',
  csv: 'text/csv', tsv: 'text/tab-separated-values', html: 'text/html', htm: 'text/html', css: 'text/css',
  json: 'application/json', xml: 'application/xml', yaml: 'application/yaml', yml: 'application/yaml',
}
// Source code, including the Cache routine types. They all count as plain text.
const CODE_EXTENSIONS = new Set([
  'mac', 'int', 'inc', 'cls', 'ro', 'csp', 'bas', 'sql', 'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'py', 'rb', 'php',
  'java', 'c', 'h', 'cpp', 'cs', 'go', 'rs', 'sh', 'ps1', 'psm1', 'bat', 'cmd', 'ini', 'cfg', 'conf', 'toml',
  'jsonl', 'diff', 'patch',
])
const BINARY_TYPES: Record<string, string> = {
  pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  svg: 'image/svg+xml', zip: 'application/zip',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
}

function extension(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot < 0 ? '' : name.slice(dot + 1).toLowerCase()
}

/**
 * Whether to try reading a file as text. The name is checked before the MIME
 * type, because browsers report .csv as an Excel file, .ts as a video, and
 * .mac as nothing at all. "maybe" means that only the bytes can tell.
 */
export function textLikelihood(name: string, mime: string | null): 'yes' | 'maybe' | 'no' {
  const ext = extension(name)
  if (ext in TEXT_TYPES || CODE_EXTENSIONS.has(ext)) return 'yes'
  if (ext in BINARY_TYPES) return 'no'
  if (mime && /^(?:text\/|application\/(?:json|xml|yaml|sql|javascript)\b)/i.test(mime)) return 'yes'
  return !mime || /^application\/octet-stream\b/i.test(mime) ? 'maybe' : 'no'
}

/**
 * The text of a file, or null when the bytes are not text. Older Windows
 * exports are not UTF-8, so with `lenient` those are read as Windows-1252.
 */
export function decodeText(bytes: Uint8Array, lenient: boolean): { text: string; encoding: string } | null {
  let encoding = 'utf-8'
  if (bytes[0] === 0xff && bytes[1] === 0xfe) encoding = 'utf-16le'
  else if (bytes[0] === 0xfe && bytes[1] === 0xff) encoding = 'utf-16be'
  const attempts = encoding === 'utf-8' && lenient ? ['utf-8', 'windows-1252'] : [encoding]
  for (const label of attempts) {
    try {
      const text = new TextDecoder(label, { fatal: true }).decode(bytes)
      return text.includes('\u0000') ? null : { text, encoding: label }
    } catch { /* not this encoding */ }
  }
  return null
}

/** One page of a long text. A page never ends inside a surrogate pair. */
export function sliceText(text: string, offset: number, limit: number): { part: string; nextOffset: number | null } {
  let end = Math.min(offset + limit, text.length)
  if (end < text.length && end - offset > 1 && /[\ud800-\udbff]/.test(text[end - 1])) end--
  return { part: text.slice(offset, end), nextOffset: end < text.length ? end : null }
}

/** Why a file name cannot be used, or null when it can. */
export function fileNameProblem(name: string): string | null {
  if (name.trim() === '' || name === '.' || name === '..') return 'file_name is empty.'
  if (/[\\/]/.test(name)) return 'file_name must be a name without a folder.'
  if (CONTROL.test(name)) return 'file_name has a control character in it.'
  return null
}

/**
 * Where an upload is stored. The random folder keeps an upload from replacing
 * a file that another row points to. Storage refuses many characters in a key,
 * so the key gets a plain version of the name and the row keeps the real one.
 */
export function storagePath(userId: string, blockId: string, unique: string, name: string): string {
  return `${userId}/${blockId}/${unique}/${name.replace(/[^A-Za-z0-9._-]/g, '_')}`
}

export function guessMimeType(name: string): string {
  const ext = extension(name)
  return TEXT_TYPES[ext] ?? BINARY_TYPES[ext] ?? (CODE_EXTENSIONS.has(ext) ? 'text/plain' : 'application/octet-stream')
}

/** The bytes of a base64 string, or null when it is not valid base64. Buffer.from() alone drops bad characters without an error. */
export function decodeBase64(value: string): Buffer | null {
  const clean = value.replace(/\s+/g, '')
  if (clean.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) return null
  return Buffer.from(clean, 'base64')
}
