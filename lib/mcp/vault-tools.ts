import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { getUserVaultConnection } from '@/lib/vault/config'
import type { VaultConnection } from '@/lib/vault/github'
import { listNotes, readNote, searchNotes, writeNote, type Failure } from '@/lib/vault/service'
import { err, ok, type ToolDeps } from './tool-result'

// MCP tools for the user's "second brain" vault: a GitHub repository of
// Markdown notes that the user connects in Settings.
//
// Isolation: every tool resolves the connection from deps.userId, the id on
// the validated MCP token. No tool accepts a repository, an owner, or a token
// as an argument, so a caller can only ever reach its own user's vault.

const NOT_CONFIGURED =
  'No vault is connected for this user. The user can connect one in PDA under Settings, Vault Connection.'

// Shared by the tools that write, so a client that shows tool descriptions but
// not the server instructions still learns where the rules are.
const RULES_NOTE =
  'The vault defines its own rules in its _meta folder. Before the first write in a conversation, read ' +
  '_meta/schema.md (note types and required properties), _meta/taxonomy.md (which folder a note goes in), ' +
  'and _meta/style.md (how the prose reads) with vault_read.'

async function withVault(
  deps: ToolDeps,
  run: (conn: VaultConnection) => Promise<ReturnType<typeof ok> | ReturnType<typeof err>>
) {
  let conn: VaultConnection | null
  try {
    conn = await getUserVaultConnection(deps.userId)
  } catch {
    return err('The vault connection could not be loaded. The user may need to reconnect it in Settings, Vault Connection.')
  }
  if (!conn) return err(NOT_CONFIGURED)
  return run(conn)
}

function failed(result: Failure) {
  return err(result.error, result.details)
}

export function registerVaultTools(server: McpServer, deps: ToolDeps) {
  server.registerTool('vault_list', {
    description:
      'List the notes in the user\'s vault: a repository of Markdown notes about their people, organizations, projects, decisions, and standing knowledge. Returns each note\'s path and title. Pass a folder to list one area.',
    inputSchema: {
      folder: z.string().max(300).optional().describe('Optional folder to list, relative to the vault root, such as "People" or "Work/Projects".'),
      limit: z.number().int().min(1).max(2000).optional().describe('Max notes to return, default 500.'),
    },
  }, async ({ folder, limit }) => withVault(deps, async conn => {
    const result = await listNotes(conn, folder, limit ?? 500)
    if (!result.ok) return failed(result)
    return ok({ notes: result.notes, total: result.total, truncated: result.truncated })
  }))

  server.registerTool('vault_read', {
    description:
      'Read one note from the user\'s vault by title or by path. Returns the full Markdown, including the properties block at the top, and the file\'s sha. Pass that sha to vault_write to update the note. Also use this to read the vault\'s rules in _meta/schema.md, _meta/taxonomy.md, and _meta/style.md.',
    inputSchema: {
      title: z.string().max(300).optional().describe('The note\'s title, which is its file name without .md. Case does not matter. Titles are unique across the vault.'),
      path: z.string().max(300).optional().describe('The note\'s path relative to the vault root, such as "People/Jane Doe.md". Use this or title.'),
    },
  }, async ({ title, path }) => withVault(deps, async conn => {
    const result = await readNote(conn, { title, path })
    if (!result.ok) return failed(result)
    return ok({ path: result.path, title: result.title, sha: result.sha, content: result.content })
  }))

  server.registerTool('vault_write', {
    description:
      'Create or update one note in the user\'s vault. Send the complete Markdown, including the properties block. ' +
      'To update a note, read it first and pass its sha; the write is refused if the note changed in the meantime. ' +
      'The write is checked against the vault\'s own rules and is refused, with the reasons, when a required property is missing or invalid, ' +
      'when the note is in the wrong folder, when another note already has the same title (update that note, or pick a more specific title), ' +
      'or when the content looks like a credential or consumer data. ' + RULES_NOTE,
    inputSchema: {
      path: z.string().min(1).max(300).describe('Where the note lives, relative to the vault root, with forward slashes and ending in .md, such as "Projects/Example/Decisions/2026-12-19 Chose the database.md". The file name is the note\'s title.'),
      content: z.string().min(1).describe('The full note: a YAML properties block between two --- lines, then the Markdown body.'),
      sha: z.string().max(100).optional().describe('The sha from vault_read. Required to update an existing note; omit it to create a new one.'),
      message: z.string().max(200).optional().describe('Optional commit message: one complete sentence ending in a period. A default is used when omitted.'),
    },
  }, async ({ path, content, sha, message }) => withVault(deps, async conn => {
    const result = await writeNote(conn, { path, content, sha, message })
    if (!result.ok) return failed(result)
    return ok({
      action: result.action,
      path: result.path,
      title: result.title,
      sha: result.sha,
      commit: result.commit,
      url: result.url,
      warnings: result.warnings,
    })
  }))

  server.registerTool('vault_search', {
    description:
      'Search the user\'s vault. Matches note titles and paths exactly as they are now, and note content through GitHub code search. ' +
      'Content search covers only what GitHub has indexed on the repository\'s default branch, so a note written in the last few minutes may be missing; the result says so. ' +
      'The search is limited to the connected vault. Search qualifiers such as repo:, org:, or in: are not accepted, and a query that contains one is refused. ' +
      'Check here before answering questions about the user\'s people, organizations, projects, or past decisions, and before creating a note that may already exist.',
    inputSchema: {
      query: z.string().min(1).max(200).describe('Plain words to look for. Every word must appear in a title or path to match by title. A word followed by a colon is read as a search qualifier and refused, unless it is inside double quotes.'),
      limit: z.number().int().min(1).max(50).optional().describe('Max results, default 20.'),
    },
  }, async ({ query, limit }) => withVault(deps, async conn => {
    const result = await searchNotes(conn, query.trim(), limit ?? 20)
    if (!result.ok) return failed(result)
    return ok({ results: result.results, note: result.note })
  }))
}
