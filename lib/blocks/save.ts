import { SupabaseClient } from '@supabase/supabase-js'
import { sanitizeHtml } from '@/lib/sanitize'
import { toStorageHtml } from './content-html'
import { embedBlock } from './embed'
import { describeSecrets, findNewSecrets } from './secret-scan'

// MCP clients send wall-clock-with-offset timestamps like "T23:59:00-05:00"
// to express "end of day" / "no specific time". Detect that wall-clock time
// on the literal ISO string — the UTC-converted instant lands on a different
// hour for every non-zero offset — and normalise to the canonical UTC-literal
// sentinel on the client's calendar date, so detection works in any viewer's
// zone. (See isDueDateOnly / isStartDateOnly in lib/date-format.ts.)
function normaliseDueDate(iso: string | null | undefined): string | null | undefined {
  if (iso == null) return iso
  const m = /^(\d{4}-\d{2}-\d{2})T23:59(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?$/.exec(iso.trim())
  return m ? `${m[1]}T23:59:59.000Z` : iso
}

function normaliseStartDate(iso: string | null | undefined): string | null | undefined {
  if (iso == null) return iso
  const m = /^(\d{4}-\d{2}-\d{2})(?:T00:00(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/.exec(iso.trim())
  return m ? `${m[1]}T00:00:00.000Z` : iso
}

// A write that adds what looks like a secret is refused until the user has
// approved it. The message names the kind and the line, never the secret.
function secretRefusal(content: string, known: string | null): string | null {
  const found = findNewSecrets(content, [known])
  if (found.length === 0) return null
  return `Not saved. The content looks like it contains: ${describeSecrets(found).join('; ')}. ` +
    'Leave it out and save again, or ask the user. Only if the user says to save it as it is, repeat the call with allow_secrets set to true.'
}

export interface CreateBlockInput {
  userId: string
  workspaceId: string
  content: string                // Markdown-ish text or HTML; converted and sanitized before storage
  entryType?: 'info' | 'task'
  propertyValueIds?: string[]
  allowSecrets?: boolean         // The user approved saving what the secret check found
  // Task-only fields. Ignored unless entryType === 'task'.
  taskStatus?: 'not_started' | 'held' | 'in_progress' | 'done'
  dueDate?: string | null        // ISO 8601 timestamp
  dueDateType?: 'deadline' | 'target' | null
  startDate?: string | null      // ISO 8601 timestamp
}

export interface CreatedBlock {
  id: string
  workspace_id: string
  content: string
  entry_type: string
  status: string
  created_at: string
  task_status?: string
  due_date?: string | null
  due_date_type?: string | null
  start_date?: string | null
  via_mcp?: boolean
}

// Server-side block insert for non-UI contexts (MCP server, future API surfaces).
// Caller passes a service-role client; we verify workspace ownership manually
// since we're outside the user's RLS context.
export async function createBlockFromMcp(
  svc: SupabaseClient,
  input: CreateBlockInput
): Promise<{ ok: true; block: CreatedBlock } | { ok: false; error: string }> {
  const entryType = input.entryType ?? 'info'

  // Verify the workspace belongs to this user before inserting.
  const { data: ws } = await svc
    .from('workspaces')
    .select('id')
    .eq('id', input.workspaceId)
    .eq('user_id', input.userId)
    .maybeSingle()
  if (!ws) return { ok: false, error: 'workspace_not_found' }

  const content = sanitizeHtml(toStorageHtml(input.content))
  const refusal = input.allowSecrets ? null : secretRefusal(content, null)
  if (refusal) return { ok: false, error: refusal }

  const taskFields = entryType === 'task' ? {
    task_status: input.taskStatus ?? 'not_started',
    due_date: normaliseDueDate(input.dueDate) ?? null,
    due_date_type: input.dueDateType ?? null,
    start_date: normaliseStartDate(input.startDate) ?? null,
  } : {}

  const { data: block, error } = await svc
    .from('journal_blocks')
    .insert({
      user_id: input.userId,
      workspace_id: input.workspaceId,
      content,
      status: 'active',
      entry_type: entryType,
      via_mcp: true,
      ...taskFields,
    })
    .select('id, workspace_id, content, entry_type, status, created_at, task_status, due_date, due_date_type, start_date, via_mcp')
    .single()

  if (error || !block) {
    console.error('[createBlockFromMcp] insert error:', error)
    return { ok: false, error: 'insert_failed' }
  }

  // Attach properties. Only accept values that resolve to a property the user owns.
  if (input.propertyValueIds && input.propertyValueIds.length > 0) {
    const { data: validValues } = await svc
      .from('property_values')
      .select('id, property_id, properties!inner(user_id)')
      .in('id', input.propertyValueIds)
      .eq('properties.user_id', input.userId)

    const validIds = new Set((validValues ?? []).map((v: { id: string }) => v.id))
    const rows = input.propertyValueIds
      .filter(id => validIds.has(id))
      .map(pvId => ({ entry_id: block.id, property_value_id: pvId }))

    if (rows.length > 0) {
      const { error: propError } = await svc.from('entry_properties').insert(rows)
      if (propError) console.error('[createBlockFromMcp] property attach error:', propError)
    }
  }

  // Fire-and-forget embed. Failures must never break the save.
  embedBlock(svc, block.id, input.userId).catch(() => {})

  return { ok: true, block: block as CreatedBlock }
}

export interface UpdateBlockInput {
  userId: string
  blockId: string
  content?: string
  allowSecrets?: boolean
  taskStatus?: 'not_started' | 'held' | 'in_progress' | 'done'
  dueDate?: string | null
  dueDateType?: 'deadline' | 'target' | null
  startDate?: string | null
  status?: 'active' | 'archived' | 'complete'
}

export async function updateBlockFromMcp(
  svc: SupabaseClient,
  input: UpdateBlockInput
): Promise<{ ok: true; block: CreatedBlock } | { ok: false; error: string }> {
  // Verify ownership before any update.
  const { data: existing } = await svc
    .from('journal_blocks')
    .select('id, user_id, is_scratch, content')
    .eq('id', input.blockId)
    .eq('user_id', input.userId)
    .is('deleted_at', null)
    .maybeSingle()
  if (!existing) return { ok: false, error: 'block_not_found' }

  // Scratchpads accept content edits only — never status/lifecycle/task changes.
  if (existing.is_scratch) {
    if (
      input.status !== undefined ||
      input.taskStatus !== undefined ||
      input.dueDate !== undefined ||
      input.dueDateType !== undefined ||
      input.startDate !== undefined
    ) {
      return { ok: false, error: 'scratch_immutable_field' }
    }
  }

  // Build the patch from only the fields the caller actually provided.
  const patch: Record<string, unknown> = {}
  let contentChanged = false
  if (input.content !== undefined) {
    const content = sanitizeHtml(toStorageHtml(input.content))
    const refusal = input.allowSecrets ? null : secretRefusal(content, existing.content)
    if (refusal) return { ok: false, error: refusal }
    patch.content = content
    contentChanged = true
  }
  if (input.taskStatus !== undefined) patch.task_status = input.taskStatus
  if (input.dueDate !== undefined) patch.due_date = normaliseDueDate(input.dueDate)
  if (input.dueDateType !== undefined) patch.due_date_type = input.dueDateType
  if (input.startDate !== undefined) patch.start_date = normaliseStartDate(input.startDate)
  if (input.status !== undefined) {
    patch.status = input.status
    // Mirror the client save flow: keep is_archived in sync with status.
    patch.is_archived = input.status === 'archived'
  }

  if (Object.keys(patch).length === 0) return { ok: false, error: 'no_fields_to_update' }

  // Stamp the block as MCP-touched on every MCP-driven update.
  patch.via_mcp = true

  const { data: block, error } = await svc
    .from('journal_blocks')
    .update(patch)
    .eq('id', input.blockId)
    .select('id, workspace_id, content, entry_type, status, created_at, task_status, due_date, due_date_type, start_date, via_mcp')
    .single()

  if (error || !block) {
    console.error('[updateBlockFromMcp] update error:', error)
    return { ok: false, error: 'update_failed' }
  }

  if (contentChanged) {
    embedBlock(svc, block.id, input.userId).catch(() => {})
  }

  return { ok: true, block: block as CreatedBlock }
}
