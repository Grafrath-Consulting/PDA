import { randomUUID } from 'node:crypto'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import {
  BUCKET, decodeBase64, decodeText, fileNameProblem, guessMimeType, ownsPath, sliceText, storagePath, textLikelihood,
} from '@/lib/attachments/files'
import { describeSecrets, findNewSecrets } from '@/lib/blocks/secret-scan'
import { err, ok, type ToolDeps } from './tool-result'

// MCP tools for the files attached to cards.
//
// Isolation: these run on the service-role client, so neither the table's RLS
// nor the bucket's policies apply. Every query on `attachments` is scoped to
// deps.userId, and every storage path is checked with ownsPath() before use,
// because a user can put any path into a row of their own.

const TEXT_PAGE = 50_000
const SIGNED_URL_SECONDS = 300
// The same limit as the web app.
const MAX_PER_BLOCK = 50
// The bucket takes 20 MB, but the host refuses a request body over 4.5 MB, and
// base64 makes a file a third larger.
const MAX_UPLOAD_BYTES = 3 * 1024 * 1024

interface AttachmentRow {
  id: string
  block_id: string | null
  file_name: string
  file_path: string
  file_size: number | null
  mime_type: string | null
  thumbnail_path: string | null
  created_at: string
}
const COLUMNS = 'id, block_id, file_name, file_path, file_size, mime_type, thumbnail_path, created_at'

/** What callers see. Storage paths stay on the server. */
function projectAttachment(a: Pick<AttachmentRow, 'id' | 'file_name' | 'file_size' | 'mime_type' | 'created_at'>) {
  return { id: a.id, file_name: a.file_name, size: a.file_size, mime_type: a.mime_type, created_at: a.created_at }
}

export async function listAttachments(deps: ToolDeps, blockId: string) {
  const { data, error } = await deps.svc
    .from('attachments')
    .select('id, file_name, file_size, mime_type, created_at')
    .eq('user_id', deps.userId)
    .eq('block_id', blockId)
    .order('created_at', { ascending: true })
  return { attachments: (data ?? []).map(projectAttachment), error }
}

async function ownsLiveBlock(deps: ToolDeps, blockId: string): Promise<boolean> {
  const { data, error } = await deps.svc
    .from('journal_blocks')
    .select('id')
    .eq('id', blockId)
    .eq('user_id', deps.userId)
    .is('deleted_at', null)
    .maybeSingle()
  if (error) throw new Error(error.message)
  return !!data
}

// Another user's attachment, a missing one, and one on a deleted card all give
// the same answer, so the answer does not reveal which ids exist.
async function loadAttachment(deps: ToolDeps, id: string): Promise<{ row: AttachmentRow } | { error: string }> {
  const { data, error } = await deps.svc
    .from('attachments')
    .select(COLUMNS)
    .eq('id', id)
    .eq('user_id', deps.userId)
    .maybeSingle()
  if (error) return { error: error.message }
  const row = data as AttachmentRow | null
  if (!row?.block_id || !(await ownsLiveBlock(deps, row.block_id))) return { error: 'attachment_not_found' }
  if (![row.file_path, row.thumbnail_path].every(p => p === null || ownsPath(deps.userId, p))) {
    console.error('[mcp attachments] The storage path is outside the user\'s folder, attachment', row.id)
    return { error: 'attachment_path_invalid' }
  }
  return { row }
}

// The card's history shows these. A lost entry must not fail the change itself.
async function logEvent(deps: ToolDeps, event: 'added' | 'deleted', blockId: string, name: string, size: number | null) {
  const { error } = await deps.svc.from('attachment_events').insert({
    block_id: blockId, user_id: deps.userId, event_type: event, filename: name, file_size: size,
  })
  if (error) console.error('[mcp attachments] The event was not logged:', error.message)
}

// Decodes an upload by the same rules as get_attachment, so that nothing it
// would show as text skips the secret check. A file with a text name that
// still does not decode, such as one with a stray null byte, is read anyway.
function textToScan(bytes: Uint8Array, name: string, mime: string): string | null {
  const isText = textLikelihood(name, mime) === 'yes'
  const decoded = decodeText(bytes, isText)
  if (decoded) return decoded.text
  return isText ? Buffer.from(bytes).toString('latin1').replace(/\0/g, '') : null
}

export function registerAttachmentTools(server: McpServer, deps: ToolDeps) {
  const bucket = () => deps.svc.storage.from(BUCKET)

  server.registerTool('get_attachment', {
    description:
      'Read a file attached to a journal entry, by attachment id from get_block. A text file (.txt, .md, .csv, .mac, and other source code) comes back as text, ' +
      `up to ${TEXT_PAGE} characters at a time; when truncated is true, call again with offset set to next_offset. ` +
      `Any other type, such as a PDF or an image, comes back as download_url, a private link that expires in ${SIGNED_URL_SECONDS / 60} minutes. ` +
      'Anyone who has that link can open the file until then, so give it only to the user.',
    inputSchema: {
      id: z.string().uuid().describe('Attachment UUID, from the attachments list in get_block.'),
      offset: z.number().int().min(0).optional().describe('Character to start from, for a long text file. Use next_offset from the previous call. Default 0.'),
    },
    annotations: { readOnlyHint: true },
  }, async ({ id, offset }) => {
    const found = await loadAttachment(deps, id)
    if ('error' in found) return err(found.error)
    const { row } = found
    const attachment = { ...projectAttachment(row), block_id: row.block_id }

    const likely = textLikelihood(row.file_name, row.mime_type)
    if (likely !== 'no') {
      const { data, error } = await bucket().download(row.file_path)
      if (error || !data) {
        console.error('[mcp get_attachment] Download failed:', error?.message)
        return err('The file could not be read from storage.')
      }
      const decoded = decodeText(new Uint8Array(await data.arrayBuffer()), likely === 'yes')
      if (decoded) {
        const start = offset ?? 0
        const total = decoded.text.length
        if (start > 0 && start >= total) return err(`offset is past the end of the file, which has ${total} characters.`)
        const { part, nextOffset } = sliceText(decoded.text, start, TEXT_PAGE)
        return ok({
          attachment,
          encoding: decoded.encoding,
          total_characters: total,
          truncated: nextOffset !== null,
          next_offset: nextOffset,
          ...(nextOffset !== null && {
            note: `This is not the whole file. It holds characters ${start} to ${nextOffset} of ${total}. Call get_attachment again with offset ${nextOffset} to continue.`,
          }),
          text: part,
        })
      }
    }

    const { data, error } = await bucket().createSignedUrl(row.file_path, SIGNED_URL_SECONDS)
    if (error || !data) {
      console.error('[mcp get_attachment] Signing failed:', error?.message)
      return err('A download link could not be created for this file.')
    }
    return ok({
      attachment,
      // Added here because the storage client does not encode a name with "&" or "#" in it.
      download_url: `${data.signedUrl}&download=${encodeURIComponent(row.file_name)}`,
      expires_in_seconds: SIGNED_URL_SECONDS,
      note: 'This file is not text, so it is returned as a private link. Anyone with the link can open the file until it expires.',
    })
  })

  server.registerTool('add_attachment', {
    description:
      'Attach a new file to an existing journal entry. Pass exactly one of text (for a text file) or content_base64 (for any other file). ' +
      `The limit is ${MAX_UPLOAD_BYTES / 1024 / 1024} MB per file; the user can attach larger files, up to 20 MB, in the PDA web app. ` +
      'It never replaces a file: if the entry already has one with the same name, the call is refused.',
    inputSchema: {
      block_id: z.string().uuid().describe('UUID of the entry to attach the file to, from search_blocks, get_block, or create_block.'),
      file_name: z.string().min(1).max(200).describe('File name with its extension and without a folder, such as "Example.mac".'),
      text: z.string().min(1).optional().describe('The file\'s contents, for a text file. Stored exactly as given, in UTF-8.'),
      content_base64: z.string().min(1).optional().describe('The file\'s bytes in base64, for a file that is not text.'),
      mime_type: z.string().max(200).regex(/^[\w.+-]+\/[\w.+-]+$/).optional().describe('Optional MIME type, such as "application/pdf". Worked out from the file name when omitted.'),
      allow_secrets: z.boolean().optional().describe(
        'Leave this out. A text file that holds what looks like a password, a key, or a Social Security or card number is refused. Set it to true only after the user has said to attach the file as it is.'
      ),
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  }, async ({ block_id, file_name, text, content_base64, mime_type, allow_secrets }) => {
    const problem = fileNameProblem(file_name)
    if (problem) return err(problem)
    if ((text === undefined) === (content_base64 === undefined)) return err('Pass exactly one of text or content_base64.')

    const bytes = text !== undefined ? Buffer.from(text, 'utf8') : decodeBase64(content_base64!)
    if (!bytes || bytes.length === 0) return err('content_base64 is not valid base64.')
    if (bytes.length > MAX_UPLOAD_BYTES) {
      return err(`The file is too large: ${bytes.length} bytes, and the limit is ${MAX_UPLOAD_BYTES}. The user can attach it in the PDA web app, which takes files up to 20 MB.`)
    }

    // The same check that cards get. It reads HTML, so the text is escaped first.
    const mimeType = mime_type ?? guessMimeType(file_name)
    const readable = allow_secrets ? null : text ?? textToScan(bytes, file_name, mimeType)
    if (readable) {
      const escaped = readable.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      const secrets = findNewSecrets(escaped, [])
      if (secrets.length > 0) {
        return err(
          `Not attached. The file looks like it contains: ${describeSecrets(secrets).join('; ')}. ` +
          'Take it out and try again, or ask the user. Only if the user says to attach the file as it is, repeat the call with allow_secrets set to true.'
        )
      }
    }

    if (!(await ownsLiveBlock(deps, block_id))) return err('block_not_found')
    const existing = await listAttachments(deps, block_id)
    if (existing.error) return err(existing.error.message)
    if (existing.attachments.length >= MAX_PER_BLOCK) return err(`This entry already has ${MAX_PER_BLOCK} attachments, which is the maximum.`)
    const same = existing.attachments.find(a => a.file_name.toLowerCase() === file_name.toLowerCase())
    if (same) {
      return err('This entry already has a file with this name. Use another name, or ask the user before deleting the existing one with delete_attachment.', { existing_attachment_id: same.id })
    }

    const path = storagePath(deps.userId, block_id, randomUUID(), file_name)
    const { error: uploadError } = await bucket().upload(path, bytes, { contentType: mimeType, upsert: false })
    if (uploadError) {
      console.error('[mcp add_attachment] Upload failed:', uploadError.message)
      return err('The file could not be saved to storage.')
    }

    const { data: row, error: insertError } = await deps.svc
      .from('attachments')
      .insert({
        user_id: deps.userId, block_id, file_name, file_path: path, file_size: bytes.length, mime_type: mimeType, thumbnail_path: null,
      })
      .select(COLUMNS)
      .single()
    if (insertError || !row) {
      console.error('[mcp add_attachment] Insert failed:', insertError?.message)
      // Without a row nothing would ever show or delete the stored file.
      const { error: cleanupError } = await bucket().remove([path])
      if (cleanupError) console.error('[mcp add_attachment] The stored file was left behind:', cleanupError.message)
      return err('The file could not be attached.')
    }

    await logEvent(deps, 'added', block_id, file_name, bytes.length)
    return ok({ attachment: { ...projectAttachment(row as AttachmentRow), block_id } })
  })

  server.registerTool('delete_attachment', {
    description:
      'Permanently delete one file attached to a journal entry. This cannot be undone, and there is no trash for files. ' +
      'Only call it when the user has asked to delete this specific file; name the file and get a yes first if there is any doubt.',
    inputSchema: {
      id: z.string().uuid().describe('Attachment UUID, from the attachments list in get_block.'),
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
  }, async ({ id }) => {
    const found = await loadAttachment(deps, id)
    if ('error' in found) return err(found.error)
    const { row } = found

    // The web app stores a file under its name, so attaching the same name
    // twice leaves two rows that share one stored file. Keep it for the other.
    const { data: sharing, error: sharingError } = await deps.svc
      .from('attachments')
      .select('id')
      .eq('user_id', deps.userId)
      .eq('file_path', row.file_path)
      .neq('id', row.id)
      .limit(1)
    if (sharingError) return err(sharingError.message)

    // Storage goes first. If it fails the row is still there to try again
    // with, and removing a file that is already gone is not an error.
    if ((sharing ?? []).length === 0) {
      const { error } = await bucket().remove([row.file_path, ...(row.thumbnail_path ? [row.thumbnail_path] : [])])
      if (error) {
        console.error('[mcp delete_attachment] Storage removal failed:', error.message)
        return err('The file could not be deleted from storage. Nothing was changed.')
      }
    }
    const { error } = await deps.svc.from('attachments').delete().eq('id', row.id).eq('user_id', deps.userId)
    if (error) {
      console.error('[mcp delete_attachment] Row removal failed:', error.message)
      return err('The attachment could not be fully deleted. Try again.')
    }

    await logEvent(deps, 'deleted', row.block_id!, row.file_name, row.file_size)
    return ok({ deleted: { id: row.id, file_name: row.file_name, block_id: row.block_id } })
  })
}
