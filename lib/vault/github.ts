// A small GitHub REST client for one user's vault repository. Every call is
// made with that user's own token against that user's own repository; nothing
// here is shared between users.
//
// Error messages are safe to return to a client or an MCP caller: they never
// include the token.

export interface VaultConnection {
  owner: string
  repo: string
  branch: string
  token: string
}

export interface TreeFile {
  path: string
  sha: string
  size: number
}

export interface VaultTree {
  files: TreeFile[]
  /** True when GitHub cut the listing short because the repository is very large. */
  truncated: boolean
}

export interface VaultFile {
  path: string
  sha: string
  content: string
}

export interface WriteResult {
  path: string
  sha: string
  commitSha: string | null
  htmlUrl: string | null
}

export interface CodeSearchHit {
  path: string
  fragments: string[]
}

export class VaultGitHubError extends Error {
  constructor(public status: number, message: string) {
    super(message)
  }
}

const API = 'https://api.github.com'

// GitHub's own naming rules, enforced before a value is placed in a URL.
const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/
const REPO_RE = /^[A-Za-z0-9._-]{1,100}$/
const BRANCH_RE = /^[A-Za-z0-9._\-/]{1,200}$/

export function validateConnectionFields(owner: string, repo: string, branch: string): string | null {
  if (!OWNER_RE.test(owner)) return 'The repository owner is not a valid GitHub user or organization name.'
  if (!REPO_RE.test(repo) || repo === '.' || repo === '..') return 'The repository name is not a valid GitHub repository name.'
  if (!BRANCH_RE.test(branch) || branch.includes('..') || branch.startsWith('/') || branch.endsWith('/')) {
    return 'The branch name is not valid.'
  }
  return null
}

function encodePath(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/')
}

function repoUrl(conn: VaultConnection, suffix: string): string {
  return `${API}/repos/${encodeURIComponent(conn.owner)}/${encodeURIComponent(conn.repo)}${suffix}`
}

async function gh(conn: VaultConnection, url: string, init?: RequestInit & { accept?: string }): Promise<Response> {
  let res: Response
  try {
    res = await fetch(url, {
      ...init,
      headers: {
        Accept: init?.accept ?? 'application/vnd.github+json',
        Authorization: `Bearer ${conn.token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'pda-vault',
        ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      },
      cache: 'no-store',
    })
  } catch {
    throw new VaultGitHubError(502, 'GitHub could not be reached.')
  }
  return res
}

function isRateLimited(res: Response): boolean {
  return (res.status === 403 || res.status === 429) &&
    (res.headers.get('x-ratelimit-remaining') === '0' || res.headers.has('retry-after'))
}

// Turns a failed response into an error a person can act on.
async function fail(res: Response, what: string): Promise<never> {
  if (res.status === 401) throw new VaultGitHubError(401, 'GitHub rejected the access token. It may have expired or been revoked.')
  if (isRateLimited(res)) throw new VaultGitHubError(429, 'GitHub rate limit reached. Try again in a minute.')
  if (res.status === 403) throw new VaultGitHubError(403, `The access token is not allowed to ${what}.`)
  if (res.status === 404) throw new VaultGitHubError(404, `GitHub could not find what was needed to ${what}. Check the repository, the branch, and that the token covers this repository.`)
  throw new VaultGitHubError(res.status, `GitHub returned an error (${res.status}) while trying to ${what}.`)
}

export interface RepoInfo {
  private: boolean
  defaultBranch: string
}

/** Confirms the token can see the repository. */
export async function getRepoInfo(conn: VaultConnection): Promise<RepoInfo> {
  const res = await gh(conn, repoUrl(conn, ''))
  if (!res.ok) await fail(res, 'read the repository')
  const data = await res.json() as { private?: boolean; default_branch?: string }
  return { private: data.private === true, defaultBranch: data.default_branch ?? 'main' }
}

/** Confirms the branch exists. */
export async function checkBranch(conn: VaultConnection): Promise<void> {
  const res = await gh(conn, repoUrl(conn, `/branches/${encodePath(conn.branch)}`))
  if (res.status === 404) throw new VaultGitHubError(404, `The branch "${conn.branch}" does not exist in this repository.`)
  if (!res.ok) await fail(res, 'read the branch')
}

/**
 * Confirms the token can write, without changing the branch. Creating a blob
 * needs the same Contents write permission a commit does, and an unreferenced
 * blob is invisible and is garbage-collected by GitHub.
 */
export async function checkWriteAccess(conn: VaultConnection): Promise<void> {
  const res = await gh(conn, repoUrl(conn, '/git/blobs'), {
    method: 'POST',
    body: JSON.stringify({ content: 'PDA vault connection check.', encoding: 'utf-8' }),
  })
  if (res.status === 403 || res.status === 404) {
    if (isRateLimited(res)) throw new VaultGitHubError(429, 'GitHub rate limit reached. Try again in a minute.')
    throw new VaultGitHubError(403, 'The access token can read this repository but cannot write to it. Give the token Contents read and write permission.')
  }
  if (res.status === 409) {
    throw new VaultGitHubError(409, 'The repository is empty. Add a first commit, then connect it.')
  }
  if (!res.ok) await fail(res, 'write to the repository')
}

/** Lists every file on the branch in one call. */
export async function getTree(conn: VaultConnection): Promise<VaultTree> {
  const res = await gh(conn, repoUrl(conn, `/git/trees/${encodePath(conn.branch)}?recursive=1`))
  if (!res.ok) await fail(res, 'list the vault')
  const data = await res.json() as { tree?: { path?: string; type?: string; sha?: string; size?: number }[]; truncated?: boolean }
  const files: TreeFile[] = []
  for (const entry of data.tree ?? []) {
    if (entry.type === 'blob' && entry.path && entry.sha) {
      files.push({ path: entry.path, sha: entry.sha, size: entry.size ?? 0 })
    }
  }
  return { files, truncated: data.truncated === true }
}

function decodeBase64(text: string): string {
  return Buffer.from(text, 'base64').toString('utf8')
}

/** Reads one file. Returns null when it does not exist. */
export async function readFile(conn: VaultConnection, path: string): Promise<VaultFile | null> {
  const res = await gh(conn, repoUrl(conn, `/contents/${encodePath(path)}?ref=${encodeURIComponent(conn.branch)}`))
  if (res.status === 404) return null
  if (!res.ok) await fail(res, 'read the note')
  const data = await res.json() as { type?: string; sha?: string; content?: string; encoding?: string; size?: number }
  if (Array.isArray(data) || data.type !== 'file' || !data.sha) {
    throw new VaultGitHubError(400, `"${path}" is a folder, not a file.`)
  }
  // The contents API leaves `content` empty for files over 1 MB; the blob API
  // serves those.
  if (data.encoding === 'base64' && (data.content || data.size === 0)) {
    return { path, sha: data.sha, content: decodeBase64(data.content ?? '') }
  }
  const blob = await gh(conn, repoUrl(conn, `/git/blobs/${data.sha}`))
  if (!blob.ok) await fail(blob, 'read the note')
  const blobData = await blob.json() as { content?: string }
  return { path, sha: data.sha, content: decodeBase64(blobData.content ?? '') }
}

/**
 * Creates or updates one file as a single commit. Pass the file's current
 * `sha` to update it; GitHub then refuses the write if the file has changed
 * since it was read, so a concurrent edit fails cleanly instead of being
 * overwritten.
 */
export async function writeFile(
  conn: VaultConnection,
  path: string,
  content: string,
  message: string,
  sha?: string
): Promise<WriteResult> {
  const res = await gh(conn, repoUrl(conn, `/contents/${encodePath(path)}`), {
    method: 'PUT',
    body: JSON.stringify({
      message,
      content: Buffer.from(content, 'utf8').toString('base64'),
      branch: conn.branch,
      ...(sha ? { sha } : {}),
    }),
  })
  if (res.status === 409 || res.status === 422) {
    throw new VaultGitHubError(409, sha
      ? 'The note changed on GitHub after it was read. Read it again and reapply the edit.'
      : 'A file already exists at this path. Read it and pass its sha to update it.')
  }
  if (!res.ok) await fail(res, 'write the note')
  const data = await res.json() as { content?: { sha?: string; html_url?: string }; commit?: { sha?: string } }
  return {
    path,
    sha: data.content?.sha ?? '',
    commitSha: data.commit?.sha ?? null,
    htmlUrl: data.content?.html_url ?? null,
  }
}

export const SEARCH_QUALIFIER_MESSAGE =
  'The search is limited to the connected vault, and search qualifiers such as repo: or org: are not accepted. ' +
  'Use plain words. To search for a word followed by a colon, put it inside double quotes.'

/** Thrown when search text carries a qualifier that could change what GitHub searches. */
export class VaultSearchQueryError extends VaultGitHubError {
  constructor() {
    super(400, SEARCH_QUALIFIER_MESSAGE)
  }
}

/**
 * True when search text contains a GitHub search qualifier: a word followed
 * by a colon, such as repo:, org:, user:, in:, or is:. A qualifier can widen
 * a search beyond the connected repository when the token covers more than
 * one, so none is accepted, whatever its name. Text inside a closed pair of
 * double quotes is a phrase and is left alone.
 *
 * This is the first line of defense only. The boundary is the check on every
 * returned item in searchCode.
 */
export function hasSearchQualifier(text: string): boolean {
  const outsideQuotes = text.replace(/"[^"]*"/g, ' ')
  return /[A-Za-z_][A-Za-z0-9_.-]*:/.test(outsideQuotes)
}

/**
 * Searches file content with GitHub code search, limited to the connected
 * repository. `terms` is the caller's text; this function adds the scope
 * itself and refuses terms that carry a qualifier of their own.
 *
 * Every returned item is checked against the connected repository, and an
 * item from anywhere else is dropped without its path or its text being
 * returned. That check is what keeps a search inside the vault.
 *
 * Code search covers only what GitHub has indexed on the repository's default
 * branch, so a note written minutes ago may not appear.
 */
export async function searchCode(
  conn: VaultConnection,
  terms: string,
  limit: number,
  options?: { extension?: string }
): Promise<CodeSearchHit[]> {
  if (hasSearchQualifier(terms)) throw new VaultSearchQueryError()

  const extension = options?.extension && /^[A-Za-z0-9]+$/.test(options.extension) ? ` extension:${options.extension}` : ''
  const q = `${terms}${extension} repo:${conn.owner}/${conn.repo}`
  const url = `${API}/search/code?q=${encodeURIComponent(q)}&per_page=${Math.min(Math.max(limit, 1), 50)}`
  const res = await gh(conn, url, { accept: 'application/vnd.github.text-match+json' })
  if (res.status === 422) return [] // GitHub could not parse the query, or the repository is not indexed yet.
  if (!res.ok) await fail(res, 'search the vault')
  const data = await res.json() as {
    items?: { path?: string; repository?: { full_name?: string }; text_matches?: { fragment?: string }[] }[]
  }

  const connected = `${conn.owner}/${conn.repo}`.toLowerCase()
  const hits: CodeSearchHit[] = []
  for (const item of data.items ?? []) {
    // GitHub treats owner and repository names without regard to case. An
    // item with no repository named is treated as foreign.
    if (item.repository?.full_name?.toLowerCase() !== connected) continue
    if (!item.path) continue
    hits.push({
      path: item.path,
      fragments: (item.text_matches ?? []).map(m => m.fragment ?? '').filter(f => f.length > 0).slice(0, 3),
    })
  }
  return hits
}
