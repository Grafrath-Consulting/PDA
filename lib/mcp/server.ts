import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { getServiceClient } from './auth'
import { err, ok, type ToolDeps } from './tool-result'
import { afterCursorFilter, decodeCursor, takePage } from './block-cursor'
import { listAttachments, registerAttachmentTools } from './attachment-tools'
import { registerVaultTools } from './vault-tools'
import { createBlockFromMcp, updateBlockFromMcp } from '@/lib/blocks/save'
import { toStorageHtml, htmlToPlainText as htmlToText } from '@/lib/blocks/content-html'
import { matchBlocks } from '@/lib/blocks/semantic-search'
import { versionString } from '@/lib/version'

// Project a raw journal_blocks row (as returned by the save helpers) into the
// same clean shape the read tools emit: HTML stripped to a `text` field, never
// a raw `content` field. Keeps every tool's block shape identical.
function projectBlock(block: {
  id: string
  workspace_id: string
  content: string | null
  entry_type: string
  status: string
  created_at: string
  task_status?: string | null
  due_date?: string | null
  due_date_type?: string | null
  start_date?: string | null
  via_mcp?: boolean
}) {
  return {
    id: block.id,
    workspace_id: block.workspace_id,
    entry_type: block.entry_type,
    status: block.status,
    created_at: block.created_at,
    task_status: block.task_status ?? null,
    due_date: block.due_date ?? null,
    due_date_type: block.due_date_type ?? null,
    start_date: block.start_date ?? null,
    via_mcp: block.via_mcp ?? false,
    text: htmlToText(block.content),
  }
}

// The embedded select that loads a block's tags, and the projection of its
// result. get_block and list_blocks share both, so a tag has one shape.
const TAGS_SELECT = 'entry_properties(property_value_id, property_values(id, label, properties(name)))'

// Supabase types nested relationships as arrays even for to-one joins, so
// normalise: take the first element of each nested array.
function projectTags(entryProperties: unknown) {
  type EntryProp = { property_values: unknown }
  return ((entryProperties ?? []) as EntryProp[]).map(ep => {
    const pv = Array.isArray(ep.property_values) ? ep.property_values[0] : ep.property_values
    const pvObj = pv as { id?: string; label?: string; properties?: unknown } | null
    const propRef = pvObj && (Array.isArray(pvObj.properties) ? pvObj.properties[0] : pvObj.properties)
    return {
      property: (propRef as { name?: string } | null)?.name,
      value: pvObj?.label,
      value_id: pvObj?.id,
    }
  })
}

// The embedded select that counts a block's files. An embedded table needs its
// own user filter: every query that uses this must also call
// .eq('attachments.user_id', userId).
const ATTACHMENTS_SELECT = 'attachments(id)'
const countAttachments = (attachments: unknown) => (Array.isArray(attachments) ? attachments.length : 0)

// Shared across every tool that accepts a block body, so clients get one
// consistent account of the format even if they surface tool descriptions but
// not the server instructions below. See lib/blocks/content-html.ts.
const CONTENT_FORMAT =
  'Written in Markdown: **bold**, *italic*, ~~struck~~, `code`, ``` fences, ' +
  '- bullets, 1. numbered, > quotes, [links](url), --- section breaks, and ' +
  '| pipe | tables | with a |---|---| delimiter row. Blank lines separate ' +
  'paragraphs. Underline is the one thing Markdown cannot express: use <u>text</u>. ' +
  'Literal < and > are preserved, so <<VLSMOTHR>> and DHDDTI\'<DU86733I are safe ' +
  'to type directly. Do not HTML-escape them.'

// Sent to the client as MCP server instructions, which well-behaved clients put
// in front of the model before it calls anything. The formatting vocabulary is
// the expensive thing to get wrong: a model that guesses will reach for
// "## Heading" and "**bold**" and, before this was documented, got literal text.
const INSTRUCTIONS = [
  'PDA is a personal journal. Entries ("blocks") are cards that live in a workspace.',
  'Call list_workspaces first and ask which workspace to use before creating anything.',
  'To find entries about a subject, use search_blocks. To read the journal in bulk or',
  'to see what changed since a point in time, page through list_blocks.',
  'An entry can have files attached. When attachment_count is above zero, get_block',
  'lists the files, and get_attachment reads one. add_attachment and delete_attachment',
  'change them.',
  '',
  // Kept near the top on purpose: some clients truncate long instructions, and
  // the formatting reference below is the part that can be cut safely.
  'The user may also have a vault: a separate repository of Markdown notes about their',
  'people, organizations, projects, and decisions (the vault_* tools). It is not the',
  'journal. Search it with vault_search before answering questions about the user\'s',
  'history. Its rules live in its own _meta folder: read _meta/schema.md,',
  '_meta/taxonomy.md, and _meta/style.md with vault_read before the first vault_write.',
  'The formatting rules below apply to journal blocks only, not to vault notes.',
  '',
  '# Formatting block content',
  '',
  'Block bodies are Markdown. Write Markdown directly - do not convert it to HTML,',
  'and do not escape it expecting it to show literally, because it is rendered.',
  '',
  '  **bold**               bold',
  '  *italic*               italic',
  '  ~~struck~~             strikethrough',
  '  `code`                 inline monospace',
  '  ```                    fenced code block - put M-code, SQL and log output here',
  '  - item                 bullet list; indent two spaces to nest',
  '  1. item                numbered list',
  '  > quoted               block quote',
  '  [text](https://...)    hyperlink',
  '  ---                    section break',
  '  | a | b |              table: header row, then a |---|---| delimiter row,',
  '  | --- | --- |          then one line per body row',
  '  | 1 | 2 |',
  '',
  'Emoji are plain Unicode - type them directly.',
  '',
  'Underline is the only formatting Markdown cannot express, so use the HTML tag:',
  '<u>text</u>. Highlighting is the same: <mark>text</mark>. Those two tags aside,',
  'do not write HTML - it is accepted for backward compatibility, not preferred.',
  '',
  '# Where this differs from standard Markdown',
  '',
  'Headings (# through ######) render as bold text, not as heading elements. A card',
  'already styles its first line as the title, so prefer a plain first line to "# Title".',
  '',
  'Underscores are never emphasis, so identifiers like DB_NAME_01 are safe to type.',
  'Use * and ** for emphasis.',
  '',
  'Emphasis has to sit on a word boundary, so M-code such as A*B*C is left alone.',
  'Put code in backticks regardless and it is never interpreted.',
  '',
  'Literal < and > are preserved. FACS letter insertions (<<VLSMOTHR>>) and',
  'comparisons (DHDDTI\'<DU86733I) can be typed as-is; do not HTML-escape them.',
  '',
  'A backslash escapes a character you want shown literally: \\*not italic\\*.',
  '',
  '# Reading back',
  '',
  'get_block, search_blocks, and list_blocks return each body as `text` in exactly',
  'this Markdown, so you can read a card, edit the text, and write it back with',
  'update_block without formatting decaying.',
].join('\n')

function registerListWorkspaces(server: McpServer, deps: ToolDeps) {
  server.registerTool('list_workspaces', {
    description:
      'List the user\'s workspaces. Call this before create_block so you can ask the user which workspace to put the entry in. Each workspace also has a permanent "scratchpad" card (scratch_block_id) — a free-form note that cannot be archived, deleted, moved, typed, or tagged. Edit it with update_scratchpad, not update_block.',
    inputSchema: {},
  }, async () => {
    const { data, error } = await deps.svc
      .from('workspaces')
      .select('id, name, emoji, color_scheme, is_default, sort_order')
      .eq('user_id', deps.userId)
      .order('sort_order', { ascending: true })
      .order('name', { ascending: true })
    if (error) return err(error.message)

    // Attach each workspace's scratchpad block id.
    const { data: scratch } = await deps.svc
      .from('journal_blocks')
      .select('id, workspace_id')
      .eq('user_id', deps.userId)
      .eq('is_scratch', true)
    const scratchByWs = new Map((scratch ?? []).map((s: { id: string; workspace_id: string }) => [s.workspace_id, s.id]))
    const workspaces = (data ?? []).map((w: { id: string }) => ({ ...w, scratch_block_id: scratchByWs.get(w.id) ?? null }))
    return ok({ workspaces })
  })
}

function registerListProperties(server: McpServer, deps: ToolDeps) {
  server.registerTool('list_properties', {
    description:
      'List custom properties (tags) the user has defined, with their possible values. Pass workspace_id to limit to properties for that workspace plus global properties. Call before create_block when the user wants to tag the entry.',
    inputSchema: {
      workspace_id: z.string().uuid().optional().describe('Optional workspace to scope properties to. Global properties are always included.'),
    },
  }, async ({ workspace_id }) => {
    let q = deps.svc
      .from('properties')
      .select('id, name, workspace_id, sort_order, property_values(id, label, color, sort_order, archived)')
      .eq('user_id', deps.userId)
      .eq('archived', false)
      .order('sort_order', { ascending: true })

    if (workspace_id) {
      q = q.or(`workspace_id.eq.${workspace_id},workspace_id.is.null`)
    }

    const { data, error } = await q
    if (error) return err(error.message)

    const properties = (data ?? []).map((p: { id: string; name: string; workspace_id: string | null; property_values: { id: string; label: string; color: string | null; archived: boolean }[] }) => ({
      id: p.id,
      name: p.name,
      workspace_id: p.workspace_id,
      values: (p.property_values ?? [])
        .filter(v => !v.archived)
        .map(v => ({ id: v.id, label: v.label, color: v.color })),
    }))
    return ok({ properties })
  })
}

const ALLOW_SECRETS = z.boolean().optional().describe(
  'Leave this out. A save that adds what looks like a password, a key, or a Social Security or card number is refused. Set it to true only after the user has said to save that content as it is.'
)

function registerCreateBlock(server: McpServer, deps: ToolDeps) {
  server.registerTool('create_block', {
    description:
      'Create a new journal entry (a "block") in the user\'s PDA. workspace_id is required — call list_workspaces first and ask the user which one to use. property_value_ids is optional; call list_properties to get available tag values. The task_*, due_*, and start_date fields are only honored when entry_type is "task".',
    inputSchema: {
      content: z.string().min(1).describe(CONTENT_FORMAT),
      workspace_id: z.string().uuid().describe('UUID of the workspace, from list_workspaces.'),
      entry_type: z.enum(['info', 'task']).optional().describe('"info" (default) for notes, "task" for actionable items.'),
      property_value_ids: z.array(z.string().uuid()).optional().describe('UUIDs of property values to attach as tags, from list_properties.'),
      task_status: z.enum(['not_started', 'held', 'in_progress', 'done']).optional().describe('Task progress (defaults to "not_started"). "held" pauses a task and excludes it from the focus panel\'s due/upcoming lists. Only used when entry_type is "task".'),
      due_date: z.string().datetime({ offset: true }).nullable().optional().describe('ISO 8601 timestamp with timezone, e.g. "2026-05-15T17:00:00-05:00". Only used when entry_type is "task".'),
      due_date_type: z.enum(['deadline', 'target']).nullable().optional().describe('"deadline" (hard) or "target" (soft). Only meaningful when due_date is set.'),
      start_date: z.string().datetime({ offset: true }).nullable().optional().describe('ISO 8601 timestamp with timezone for when the task should begin. Only used when entry_type is "task".'),
      allow_secrets: ALLOW_SECRETS,
    },
  }, async ({ content, workspace_id, entry_type, property_value_ids, task_status, due_date, due_date_type, start_date, allow_secrets }) => {
    const result = await createBlockFromMcp(deps.svc, {
      userId: deps.userId,
      workspaceId: workspace_id,
      content,
      entryType: entry_type,
      propertyValueIds: property_value_ids,
      allowSecrets: allow_secrets,
      taskStatus: task_status,
      dueDate: due_date,
      dueDateType: due_date_type,
      startDate: start_date,
    })
    if (!result.ok) return err(result.error)
    return ok({ block: projectBlock(result.block) })
  })
}

function registerUpdateBlock(server: McpServer, deps: ToolDeps) {
  server.registerTool('update_block', {
    description:
      'Edit an existing journal entry. Use this to: change content, mark a task as in_progress or done (task_status), set or clear a due date, or archive/restore a block (status). Only the fields you pass are updated; omit fields you want to leave alone. Pass null to clear an optional field. Do not use this on a scratchpad card (it cannot be archived/typed/etc.) — use update_scratchpad instead.',
    inputSchema: {
      id: z.string().uuid().describe('Block UUID, from search_blocks, get_block, or create_block.'),
      content: z.string().min(1).optional().describe(`New body. ${CONTENT_FORMAT} Re-fires the semantic search index.`),
      task_status: z.enum(['not_started', 'held', 'in_progress', 'done']).optional().describe('Task progress. Use "held" to pause (hides from the focus panel without losing the due date), or "done" to mark complete.'),
      due_date: z.string().datetime({ offset: true }).nullable().optional().describe('ISO 8601 timestamp with timezone, or null to clear.'),
      due_date_type: z.enum(['deadline', 'target']).nullable().optional().describe('"deadline" (hard) or "target" (soft), or null to clear.'),
      start_date: z.string().datetime({ offset: true }).nullable().optional().describe('ISO 8601 timestamp with timezone, or null to clear.'),
      status: z.enum(['active', 'archived', 'complete']).optional().describe('"archived" hides the block from the active feed. "active" restores it. "complete" marks it done at the block level (separate from task_status).'),
      allow_secrets: ALLOW_SECRETS,
    },
  }, async ({ id, content, task_status, due_date, due_date_type, start_date, status, allow_secrets }) => {
    const result = await updateBlockFromMcp(deps.svc, {
      userId: deps.userId,
      blockId: id,
      content,
      taskStatus: task_status,
      dueDate: due_date,
      dueDateType: due_date_type,
      startDate: start_date,
      status,
      allowSecrets: allow_secrets,
    })
    if (!result.ok) return err(result.error)
    return ok({ block: projectBlock(result.block) })
  })
}

function registerSearchBlocks(server: McpServer, deps: ToolDeps) {
  server.registerTool('search_blocks', {
    description:
      'Search the user\'s journal entries. Use mode="semantic" (default) for conceptual matches across topic/meaning. Use mode="text" for literal substring matches. Returns ranked blocks with snippets. The search does not look inside attached files; attachment_count says how many an entry has, and get_block lists them.',
    inputSchema: {
      query: z.string().min(1).describe('What to search for.'),
      mode: z.enum(['semantic', 'text']).optional().describe('"semantic" (default) or "text".'),
      limit: z.number().int().min(1).max(50).optional().describe('Max results, default 10.'),
      workspace_id: z.string().uuid().optional().describe('Optional workspace filter.'),
    },
  }, async ({ query, mode, limit, workspace_id }) => {
    const m = mode ?? 'semantic'
    const lim = limit ?? 10

    if (m === 'semantic') {
      if (!process.env.VOYAGE_API_KEY) return err('embedding_not_configured')

      let matches
      try {
        matches = await matchBlocks(deps.svc, deps.userId, query.trim(), { limit: lim, workspaceId: workspace_id })
      } catch (e) {
        console.error('[mcp search_blocks] Error:', e)
        return err('Semantic search failed. Try again, or use mode="text".')
      }
      if (matches.length === 0) return ok({ results: [] })

      let blockQuery = deps.svc
        .from('journal_blocks')
        .select(`id, content, entry_type, status, workspace_id, created_at, ${ATTACHMENTS_SELECT}`)
        .in('id', matches.map(m => m.block_id))
        .eq('user_id', deps.userId)
        .eq('attachments.user_id', deps.userId)
        .eq('is_scratch', false)
        .is('deleted_at', null)
      if (workspace_id) blockQuery = blockQuery.eq('workspace_id', workspace_id)

      const { data: blocks, error: blocksError } = await blockQuery
      if (blocksError) return err(blocksError.message)
      const blockMap = new Map((blocks ?? []).map(b => [b.id, b]))
      const results = matches
        .map(({ block_id, chunk_text, similarity }) => {
          const b = blockMap.get(block_id)
          if (!b) return null
          return {
            id: b.id,
            workspace_id: b.workspace_id,
            entry_type: b.entry_type,
            status: b.status,
            created_at: b.created_at,
            attachment_count: countAttachments(b.attachments),
            text: htmlToText(b.content),
            matched_chunk: chunk_text,
            similarity: Number(similarity.toFixed(3)),
          }
        })
        .filter(Boolean)
      return ok({ results })
    }

    // text mode — case-insensitive substring on content (HTML)
    let q = deps.svc
      .from('journal_blocks')
      .select(`id, content, entry_type, status, workspace_id, created_at, ${ATTACHMENTS_SELECT}`)
      .eq('user_id', deps.userId)
      .eq('attachments.user_id', deps.userId)
      .eq('is_scratch', false)
      .is('deleted_at', null)
      .ilike('content', `%${query}%`)
      .order('created_at', { ascending: false })
      .limit(lim)
    if (workspace_id) q = q.eq('workspace_id', workspace_id)

    const { data, error } = await q
    if (error) return err(error.message)

    const results = (data ?? []).map(b => ({
      id: b.id,
      workspace_id: b.workspace_id,
      entry_type: b.entry_type,
      status: b.status,
      created_at: b.created_at,
      attachment_count: countAttachments(b.attachments),
      text: htmlToText(b.content),
    }))
    return ok({ results })
  })
}

function registerGetBlock(server: McpServer, deps: ToolDeps) {
  server.registerTool('get_block', {
    description:
      'Fetch a single journal entry by ID, including its tags and a list of its attached files (id, file_name, size in bytes, mime_type). Read a file with get_attachment. Use this after search_blocks when you want full context on a specific result.',
    inputSchema: {
      id: z.string().uuid().describe('Block UUID, from search_blocks or create_block.'),
    },
  }, async ({ id }) => {
    const { data: block, error } = await deps.svc
      .from('journal_blocks')
      .select(`id, content, entry_type, status, workspace_id, created_at, task_status, due_date, owner_id, ${TAGS_SELECT}`)
      .eq('id', id)
      .eq('user_id', deps.userId)
      .is('deleted_at', null)
      .maybeSingle()
    if (error) return err(error.message)
    if (!block) return err('block_not_found')

    const files = await listAttachments(deps, block.id)
    if (files.error) return err(files.error.message)

    return ok({
      block: {
        id: block.id,
        workspace_id: block.workspace_id,
        entry_type: block.entry_type,
        status: block.status,
        task_status: block.task_status,
        due_date: block.due_date,
        owner_id: block.owner_id,
        created_at: block.created_at,
        text: htmlToText(block.content),
        properties: projectTags(block.entry_properties),
        attachments: files.attachments,
      },
    })
  })
}

const LIST_BLOCKS_DEFAULT_LIMIT = 100
const LIST_BLOCKS_MAX_LIMIT = 200

function registerListBlocks(server: McpServer, deps: ToolDeps) {
  server.registerTool('list_blocks', {
    description:
      'List the user\'s journal entries in the order they last changed, oldest change first, with their tags. Use this to read the journal in bulk or to find what changed since a point in time; use search_blocks to find entries about a subject. Archived and complete entries are included, so a status change is visible. Deleted entries and the workspace scratchpad cards are left out. Results are paged: when next_cursor is not null, call again with it as cursor (and the same other arguments) to get the next page. To pick up later changes, pass the updated_at of the last entry you received as updated_since; that entry is returned again, because the comparison includes the instant itself. An entry\'s updated_at moves on any change to the entry itself, but adding or removing a tag or an attached file alone does not move it. attachment_count says how many files an entry has; get_block lists them.',
    inputSchema: {
      updated_since: z.string().datetime({ offset: true }).optional().describe('Only entries last changed at or after this ISO 8601 timestamp with timezone, e.g. "2026-05-15T17:00:00Z". Pass an updated_at value back exactly as it was returned.'),
      workspace_id: z.string().uuid().optional().describe('Optional workspace filter, from list_workspaces.'),
      limit: z.number().int().min(1).max(LIST_BLOCKS_MAX_LIMIT).optional().describe(`Max entries per page, default ${LIST_BLOCKS_DEFAULT_LIMIT}, maximum ${LIST_BLOCKS_MAX_LIMIT}.`),
      cursor: z.string().min(1).max(200).optional().describe('next_cursor from the previous page. Opaque; do not build or edit it.'),
    },
  }, async ({ updated_since, workspace_id, limit, cursor }) => {
    const lim = limit ?? LIST_BLOCKS_DEFAULT_LIMIT

    let q = deps.svc
      .from('journal_blocks')
      .select(`id, content, entry_type, status, workspace_id, created_at, updated_at, task_status, due_date, ${TAGS_SELECT}, ${ATTACHMENTS_SELECT}`)
      .eq('user_id', deps.userId)
      .eq('attachments.user_id', deps.userId)
      .eq('is_scratch', false)
      .is('deleted_at', null)
      // The id breaks ties between rows changed in the same instant, which
      // keeps the order total and the paging stable. See block-cursor.ts.
      .order('updated_at', { ascending: true })
      .order('id', { ascending: true })
      // One row more than the page, to learn whether another page follows.
      .limit(lim + 1)
    if (workspace_id) q = q.eq('workspace_id', workspace_id)
    if (updated_since) q = q.gte('updated_at', updated_since)
    if (cursor) {
      const after = decodeCursor(cursor)
      if (!after) return err('invalid_cursor')
      q = q.or(afterCursorFilter(after))
    }

    const { data, error } = await q
    if (error) return err(error.message)

    const { page, nextCursor } = takePage(data ?? [], lim)
    const blocks = page.map(b => ({
      id: b.id,
      workspace_id: b.workspace_id,
      entry_type: b.entry_type,
      status: b.status,
      task_status: b.task_status,
      due_date: b.due_date,
      created_at: b.created_at,
      updated_at: b.updated_at,
      attachment_count: countAttachments(b.attachments),
      text: htmlToText(b.content),
      properties: projectTags(b.entry_properties),
    }))
    return ok({ blocks, next_cursor: nextCursor })
  })
}

function registerUpdateScratchpad(server: McpServer, deps: ToolDeps) {
  server.registerTool('update_scratchpad', {
    description:
      'Edit a workspace\'s permanent scratchpad card — a free-form note that is always visible and cannot be archived, deleted, moved, typed, or tagged. Use mode="append" to add to the existing note (default) or mode="replace" to overwrite it. Get scratch_block_id / workspace_id from list_workspaces.',
    inputSchema: {
      workspace_id: z.string().uuid().describe('UUID of the workspace whose scratchpad to edit, from list_workspaces.'),
      content: z.string().min(1).describe(`Text to write. ${CONTENT_FORMAT}`),
      mode: z.enum(['append', 'replace']).optional().describe('"append" (default) adds to the existing note; "replace" overwrites it.'),
      allow_secrets: ALLOW_SECRETS,
    },
  }, async ({ workspace_id, content, mode, allow_secrets }) => {
    const { data: scratch } = await deps.svc
      .from('journal_blocks')
      .select('id, content')
      .eq('user_id', deps.userId)
      .eq('workspace_id', workspace_id)
      .eq('is_scratch', true)
      .maybeSingle()
    if (!scratch) return err('scratchpad_not_found')

    // Convert before concatenating so the addition is not reinterpreted in the
    // context of whatever HTML already sits in the scratchpad. toStorageHtml is
    // idempotent on its own output, so the second pass inside
    // updateBlockFromMcp leaves both halves unchanged.
    const addition = toStorageHtml(content)
    const newContent = (mode ?? 'append') === 'append'
      ? `${scratch.content ?? ''}\n${addition}`
      : addition

    const result = await updateBlockFromMcp(deps.svc, {
      userId: deps.userId,
      blockId: scratch.id,
      content: newContent,
      allowSecrets: allow_secrets,
    })
    if (!result.ok) return err(result.error)
    return ok({ block: projectBlock(result.block) })
  })
}

export function buildMcpServer(userId: string): McpServer {
  const server = new McpServer(
    { name: 'pda', version: versionString() },
    { capabilities: { tools: {} }, instructions: INSTRUCTIONS }
  )
  const deps: ToolDeps = { svc: getServiceClient(), userId }
  registerListWorkspaces(server, deps)
  registerListProperties(server, deps)
  registerCreateBlock(server, deps)
  registerUpdateBlock(server, deps)
  registerSearchBlocks(server, deps)
  registerGetBlock(server, deps)
  registerListBlocks(server, deps)
  registerUpdateScratchpad(server, deps)
  registerAttachmentTools(server, deps)
  registerVaultTools(server, deps)
  return server
}
