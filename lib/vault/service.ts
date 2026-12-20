import { aliasesOf, isNotePath, parseNote, titleFromPath } from './frontmatter'
import {
  getTree, hasSearchQualifier, readFile, searchCode, writeFile,
  SEARCH_QUALIFIER_MESSAGE, VaultGitHubError, VaultSearchQueryError,
  type VaultConnection, type VaultTree,
} from './github'
import { checkFileName, parseSchema, validateNote, VaultSchemaError, type VaultSchema } from './schema'
import {
  DEFAULT_SCAN_RULES, parseScanRules, scanContent, VaultScanRulesError,
  type ScanFinding, type ScanRules,
} from './scan'
import { findRedundantAliases, findTitleCollisions, type TitleCollision } from './titles'

// The vault operations behind the MCP tools. Each takes the calling user's
// own connection; nothing here looks up or touches another user's vault.

export const SCHEMA_PATH = '_meta/schema.yaml'
export const SCAN_RULES_PATH = '_meta/scan-rules.yaml'
const META_FOLDER = '_meta'
const MAX_NOTE_CHARS = 500_000

export type Failure = { ok: false; error: string; details?: Record<string, unknown> }

function failure(error: string, details?: Record<string, unknown>): Failure {
  return { ok: false, error, details }
}

function fromError(e: unknown): Failure {
  if (e instanceof VaultGitHubError || e instanceof VaultSchemaError || e instanceof VaultScanRulesError) {
    return failure(e.message)
  }
  throw e
}

// ---------------------------------------------------------------------------
// Pure checks (no network)
// ---------------------------------------------------------------------------

/** Folders and files whose names start with a dot are tooling, not notes. */
function isHidden(path: string): boolean {
  return path.split('/').some(segment => segment.startsWith('.'))
}

function isListedNote(path: string): boolean {
  return isNotePath(path) && !isHidden(path)
}

/** Checks that a path is one this tool may write. Returns problems, empty when the path is fine. */
export function checkNotePath(path: string): string[] {
  const problems: string[] = []
  if (!path || path !== path.trim()) return ['The path is empty or has leading or trailing spaces.']
  if (path.length > 300) problems.push('The path is longer than 300 characters.')
  if (path.includes('\\')) problems.push('The path must use forward slashes.')
  if (path.startsWith('/')) problems.push('The path must be relative to the vault root, with no leading slash.')
  const segments = path.split('/')
  if (segments.some(s => s.length === 0)) problems.push('The path has an empty folder name.')
  if (segments.some(s => s === '.' || s === '..')) problems.push('The path must not contain "." or ".." segments.')
  if (segments.some(s => s.startsWith('.'))) problems.push('Folders and files that start with a dot are not notes and cannot be written here.')
  if (segments.some(s => s !== s.trim() || s.endsWith('.'))) problems.push('A folder or file name must not start or end with a space or end with a period.')
  if (!/\.md$/.test(path)) problems.push('A note path must end in .md.')
  else if (titleFromPath(path).trim().length === 0) problems.push('The note has no title.')
  if (segments[0] === META_FOLDER) {
    problems.push('The standards in _meta belong to the vault owner and are not changed through this tool.')
  }
  return problems
}

export interface WriteCheckInput {
  path: string
  content: string
  /** Every file path currently in the vault. */
  existingPaths: string[]
  /** The vault's schema, or null when it has none. */
  schema: VaultSchema | null
  scanRules: ScanRules
}

export interface WriteCheck {
  errors: string[]
  warnings: string[]
  collisions: TitleCollision[]
  findings: ScanFinding[]
}

/** Everything that can be decided about a write without the network. */
export function checkNoteWrite(input: WriteCheckInput): WriteCheck {
  const { path, content, existingPaths, schema, scanRules } = input
  const errors = checkNotePath(path)
  const warnings: string[] = []
  if (errors.length > 0) return { errors, warnings, collisions: [], findings: [] }

  if (content.trim().length === 0) errors.push('The note is empty.')
  if (content.length > MAX_NOTE_CHARS) errors.push(`The note is longer than ${MAX_NOTE_CHARS.toLocaleString('en-US')} characters.`)

  if (schema) {
    const result = validateNote(schema, path, content)
    errors.push(...result.errors)
    warnings.push(...result.warnings)
  } else {
    errors.push(...checkFileName(path, null))
    warnings.push('This vault has no _meta/schema.yaml, so the note\'s properties were not checked.')
  }

  const aliases = aliasesOf(parseNote(content).frontmatter)
  const redundant = findRedundantAliases(path, aliases)
  if (redundant.length > 0) {
    warnings.push(`These aliases repeat the title or each other: ${redundant.join(', ')}.`)
  }

  return {
    errors,
    warnings,
    collisions: findTitleCollisions(existingPaths, path, aliases),
    findings: scanContent(scanRules, path, content),
  }
}

/** Notes are stored with LF line endings and a final newline. */
export function normalizeContent(content: string): string {
  const text = content.replace(/\r\n?/g, '\n')
  return text.endsWith('\n') ? text : `${text}\n`
}

export function defaultCommitMessage(path: string, isUpdate: boolean): string {
  return `${isUpdate ? 'Update' : 'Add'} the note "${titleFromPath(path)}" through PDA.`
}

function cleanCommitMessage(message: string | undefined, path: string, isUpdate: boolean): string {
  const text = (message ?? '').replace(/\s+/g, ' ').trim().slice(0, 200)
  return text.length > 0 ? text : defaultCommitMessage(path, isUpdate)
}

// ---------------------------------------------------------------------------
// Rules: loaded from the user's own vault
// ---------------------------------------------------------------------------

interface VaultRules {
  schema: VaultSchema | null
  scanRules: ScanRules
  /** True when the vault has no scan-rules.yaml and the bundled defaults were used. */
  usedDefaultScanRules: boolean
}

async function loadRules(conn: VaultConnection, tree: VaultTree): Promise<VaultRules> {
  const has = (path: string) => tree.files.some(f => f.path === path)
  const [schemaFile, scanFile] = await Promise.all([
    has(SCHEMA_PATH) ? readFile(conn, SCHEMA_PATH) : Promise.resolve(null),
    has(SCAN_RULES_PATH) ? readFile(conn, SCAN_RULES_PATH) : Promise.resolve(null),
  ])
  return {
    schema: schemaFile ? parseSchema(schemaFile.content) : null,
    scanRules: scanFile ? parseScanRules(scanFile.content) : DEFAULT_SCAN_RULES,
    usedDefaultScanRules: !scanFile,
  }
}

// ---------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------

export interface NoteRef {
  path: string
  title: string
}

export async function listNotes(
  conn: VaultConnection,
  folder: string | undefined,
  limit: number
): Promise<{ ok: true; notes: NoteRef[]; total: number; truncated: boolean } | Failure> {
  try {
    const tree = await getTree(conn)
    const prefix = (folder ?? '').replace(/^\/+|\/+$/g, '')
    const matching = tree.files
      .map(f => f.path)
      .filter(isListedNote)
      .filter(path => prefix === '' || path.startsWith(`${prefix}/`))
      .sort((a, b) => a.localeCompare(b))
    return {
      ok: true,
      notes: matching.slice(0, limit).map(path => ({ path, title: titleFromPath(path) })),
      total: matching.length,
      truncated: tree.truncated || matching.length > limit,
    }
  } catch (e) {
    return fromError(e)
  }
}

export async function readNote(
  conn: VaultConnection,
  target: { path?: string; title?: string }
): Promise<{ ok: true; path: string; title: string; sha: string; content: string } | Failure> {
  try {
    let path = target.path?.trim()
    if (!path) {
      const wanted = (target.title ?? '').trim().toLowerCase()
      if (!wanted) return failure('Give either a path or a title.')
      const notes = (await getTree(conn)).files.map(f => f.path).filter(isListedNote)
      path = notes.find(p => titleFromPath(p).toLowerCase() === wanted)
      if (!path) {
        const similar = notes
          .filter(p => titleFromPath(p).toLowerCase().includes(wanted))
          .slice(0, 10)
          .map(p => ({ path: p, title: titleFromPath(p) }))
        return failure('No note has that title.', { similar })
      }
    } else if (path.startsWith('/') || path.split('/').some(s => s === '..' || s === '.git')) {
      return failure('The path is not valid.')
    }

    const file = await readFile(conn, path)
    if (!file) return failure('No file exists at that path.')
    return { ok: true, path: file.path, title: titleFromPath(file.path), sha: file.sha, content: file.content }
  } catch (e) {
    return fromError(e)
  }
}

// Titles are checked exactly against the tree. Aliases live inside files, so
// an existing note whose alias equals the new title can only be found by
// content search, which is best effort: GitHub's index can lag.
async function findAliasHolder(conn: VaultConnection, path: string): Promise<{ holder: string | null; checked: boolean }> {
  const title = titleFromPath(path)
  try {
    // The title goes in as one quoted phrase, so nothing in it can act as a
    // search qualifier.
    const hits = await searchCode(conn, `"${title.replace(/"/g, '')}"`, 5, { extension: 'md' })
    for (const hit of hits) {
      if (hit.path === path || !isListedNote(hit.path)) continue
      const file = await readFile(conn, hit.path)
      if (!file) continue
      const aliases = aliasesOf(parseNote(file.content).frontmatter).map(a => a.toLowerCase())
      if (aliases.includes(title.toLowerCase())) return { holder: hit.path, checked: true }
    }
    return { holder: null, checked: true }
  } catch (e) {
    if (e instanceof VaultGitHubError) return { holder: null, checked: false }
    throw e
  }
}

export interface WriteNoteInput {
  path: string
  content: string
  sha?: string
  message?: string
}

export type WriteNoteResult =
  | { ok: true; action: 'created' | 'updated'; path: string; title: string; sha: string; commit: string | null; url: string | null; warnings: string[] }
  | Failure

export async function writeNote(conn: VaultConnection, input: WriteNoteInput): Promise<WriteNoteResult> {
  try {
    const path = input.path
    const pathProblems = checkNotePath(path)
    if (pathProblems.length > 0) return failure('The path is not valid.', { problems: pathProblems })

    const content = normalizeContent(input.content)
    const tree = await getTree(conn)
    const existing = tree.files.find(f => f.path === path)

    if (existing && !input.sha) {
      return failure('A note already exists at this path. Read it with vault_read, then pass its sha to update it.', { path, sha: existing.sha })
    }
    if (!existing && input.sha) {
      return failure('No note exists at this path, so there is nothing to update. Omit sha to create it.')
    }
    if (tree.truncated) {
      return failure('This vault is too large for GitHub to list in one request, so title uniqueness cannot be checked. Writing is unavailable.')
    }

    const rules = await loadRules(conn, tree)
    const check = checkNoteWrite({
      path,
      content,
      existingPaths: tree.files.map(f => f.path),
      schema: rules.schema,
      scanRules: rules.scanRules,
    })

    if (check.findings.length > 0) {
      return failure(
        'The note was not written because it appears to contain a credential or consumer data. Describe such content in general terms and link to its source instead.',
        { findings: check.findings }
      )
    }
    if (check.collisions.length > 0) {
      return failure(
        'Another note already has this title. If it describes the same thing, update that note. If it describes a different thing, choose a more specific title.',
        { collisions: check.collisions }
      )
    }
    if (check.errors.length > 0) {
      return failure('The note does not meet the vault\'s rules. See _meta/schema.md in the vault.', { problems: check.errors, warnings: check.warnings })
    }

    const warnings = [...check.warnings]
    if (rules.usedDefaultScanRules) {
      warnings.push('This vault has no _meta/scan-rules.yaml, so PDA\'s built-in scan rules were used.')
    }

    if (!existing) {
      const alias = await findAliasHolder(conn, path)
      if (alias.holder) {
        return failure(
          'An existing note uses this title as an alias. Update that note, or choose a more specific title.',
          { collisions: [{ name: titleFromPath(path), existingPath: alias.holder }] }
        )
      }
      warnings.push(alias.checked
        ? 'Existing aliases were checked with GitHub content search, which can miss notes written in the last few minutes.'
        : 'Existing aliases could not be checked because GitHub content search was unavailable. Titles were checked.')
    }

    const written = await writeFile(conn, path, content, cleanCommitMessage(input.message, path, !!existing), input.sha)
    return {
      ok: true,
      action: existing ? 'updated' : 'created',
      path,
      title: titleFromPath(path),
      sha: written.sha,
      commit: written.commitSha,
      url: written.htmlUrl,
      warnings,
    }
  } catch (e) {
    return fromError(e)
  }
}

export interface SearchResult {
  path: string
  title: string
  matched: 'title' | 'content'
  fragments?: string[]
}

export const CONTENT_SEARCH_NOTE =
  'Content matches come from GitHub code search, which covers only what GitHub has indexed on the repository\'s default branch. A note written in the last few minutes may be missing.'

export async function searchNotes(
  conn: VaultConnection,
  query: string,
  limit: number
): Promise<{ ok: true; results: SearchResult[]; note: string } | Failure> {
  try {
    const words = query.toLowerCase().split(/\s+/).filter(w => w.length > 0)
    if (words.length === 0) return failure('The search query is empty.')
    // Refuse the whole search, not just its content half: a caller that sent
    // a qualifier should learn that it was not honored.
    if (hasSearchQualifier(query)) return failure(SEARCH_QUALIFIER_MESSAGE)

    const notes = (await getTree(conn)).files.map(f => f.path).filter(isListedNote)
    const results: SearchResult[] = notes
      .filter(path => {
        const haystack = path.toLowerCase()
        return words.every(w => haystack.includes(w))
      })
      .sort((a, b) => titleFromPath(a).length - titleFromPath(b).length)
      .map(path => ({ path, title: titleFromPath(path), matched: 'title' as const }))

    let note = CONTENT_SEARCH_NOTE
    try {
      const seen = new Set(results.map(r => r.path))
      for (const hit of await searchCode(conn, query, limit, { extension: 'md' })) {
        if (seen.has(hit.path) || !isListedNote(hit.path)) continue
        seen.add(hit.path)
        results.push({ path: hit.path, title: titleFromPath(hit.path), matched: 'content', fragments: hit.fragments })
      }
    } catch (e) {
      if (e instanceof VaultSearchQueryError) return failure(e.message)
      if (!(e instanceof VaultGitHubError)) throw e
      note = `Content search was unavailable (${e.message}), so only titles and paths were searched.`
    }

    return { ok: true, results: results.slice(0, limit), note }
  } catch (e) {
    return fromError(e)
  }
}

export interface ConnectionCheck {
  private: boolean
  noteCount: number
  hasSchema: boolean
  hasScanRules: boolean
}

/** Used by the settings screen's Test button: what PDA sees through the saved connection. */
export async function describeVault(conn: VaultConnection, isPrivate: boolean): Promise<ConnectionCheck> {
  const tree = await getTree(conn)
  return {
    private: isPrivate,
    noteCount: tree.files.filter(f => isListedNote(f.path)).length,
    hasSchema: tree.files.some(f => f.path === SCHEMA_PATH),
    hasScanRules: tree.files.some(f => f.path === SCAN_RULES_PATH),
  }
}
