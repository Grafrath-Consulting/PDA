import assert from 'node:assert/strict'
import { afterEach, beforeEach, test } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { decodeText, ownsPath, sliceText, textLikelihood } from '@/lib/attachments/files'
import { buildMcpServer } from '@/lib/mcp/server'

// The real MCP server and the real Supabase client run here, against a small
// stand-in for the database and storage at the network level. Like the
// service-role client, the stand-in enforces no ownership of its own, so a
// missing user filter in a tool shows up as a leak.

const ALICE = 'aaaaaaaa-0000-4000-8000-000000000001'
const BOB = 'bbbbbbbb-0000-4000-8000-000000000002'
const uuid = (n: number) => `cccccccc-0000-4000-8000-${String(n).padStart(12, '0')}`
const ALICE_CARD = uuid(1), BOB_CARD = uuid(2), DELETED_CARD = uuid(3)
const ALICE_FILE = uuid(11), BOB_FILE = uuid(12)

type Row = Record<string, unknown>
let tables: Record<string, Row[]>
let files: Map<string, Uint8Array>
let requests: { method: string; url: URL }[]
let failInsertInto: string | null
let failRemove: boolean

const card = (id: string, user: string, extra: Row = {}): Row => ({
  id, user_id: user, content: '<p>Routine notes</p>', entry_type: 'info', status: 'active', workspace_id: uuid(90),
  created_at: '2026-12-31T12:00:00Z', updated_at: '2026-12-31T12:00:00Z', is_scratch: false, deleted_at: null, entry_properties: [], ...extra,
})
function attach(id: string, user: string, block: string, name: string, body: string | Uint8Array, extra: Row = {}): Row {
  const path = `${user}/${block}/${name}`
  const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : body
  files.set(path, bytes)
  const row = {
    id, user_id: user, block_id: block, file_name: name, file_path: path, file_size: bytes.length,
    mime_type: null, thumbnail_path: null, created_at: '2026-12-31T12:00:00Z', ...extra,
  }
  tables.attachments.push(row)
  return row
}

const json = (body: unknown, status = 200) => Response.json(body, { status })

function matches(row: Row, params: URLSearchParams): boolean {
  for (const [key, value] of Array.from(params)) {
    if (['select', 'order', 'limit', 'columns'].includes(key) || key.includes('.')) continue
    const actual = String(row[key] ?? null)
    if (value.startsWith('eq.')) { if (actual !== value.slice(3)) return false }
    else if (value.startsWith('neq.')) { if (actual === value.slice(4)) return false }
    else if (value.startsWith('is.')) { if (actual !== value.slice(3)) return false }
    else if (value.startsWith('ilike.')) { if (!actual.toLowerCase().includes(value.slice(6).replace(/%/g, '').toLowerCase())) return false }
    else throw new Error(`The test database does not know the filter ${key}=${value}`)
  }
  return true
}

async function database(table: string, url: URL, method: string, req: Request): Promise<Response> {
  const single = (req.headers.get('accept') ?? '').includes('vnd.pgrst.object')
  if (method === 'POST') {
    if (failInsertInto === table) return json({ message: 'insert refused' }, 500)
    const row = { id: uuid(500 + tables[table].length), created_at: '2026-12-31T13:00:00Z', ...await req.json() as Row }
    tables[table].push(row)
    return json(single ? row : [row], 201)
  }
  const hits = tables[table].filter(r => matches(r, url.searchParams))
  if (method === 'DELETE') {
    tables[table] = tables[table].filter(r => !hits.includes(r))
    return new Response(null, { status: 204 })
  }
  let found = hits.slice(0, Number(url.searchParams.get('limit') ?? 1000))
  if (url.searchParams.get('select')?.includes('attachments(')) {
    const owner = url.searchParams.get('attachments.user_id')
    found = found.map(r => ({
      ...r, attachments: tables.attachments.filter(a => a.block_id === r.id && (!owner || owner === `eq.${a.user_id}`)).map(a => ({ id: a.id })),
    }))
  }
  return json(single ? found[0] : found)
}

async function storage(url: URL, method: string, req: Request): Promise<Response> {
  const path = decodeURIComponent(url.pathname.replace(/^\/storage\/v1\/object\/(?:sign\/)?attachments\/?/, ''))
  if (url.pathname.includes('/object/sign/')) return json({ signedURL: `/object/sign/attachments/${path}?token=t` })
  if (method === 'DELETE') {
    if (failRemove) return json({ message: 'storage is down' }, 500)
    for (const p of (await req.json() as { prefixes: string[] }).prefixes) files.delete(p)
    return json([])
  }
  if (method === 'POST') {
    files.set(path, new Uint8Array(await req.arrayBuffer()))
    return json({ Id: 'x', Key: `attachments/${path}` })
  }
  const body = files.get(path)
  return body ? new Response(Buffer.from(body)) : json({ message: 'Object not found' }, 404)
}

const realFetch = globalThis.fetch
const realError = console.error
beforeEach(() => {
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://supabase.test'
  process.env.SUPABASE_SECRET_KEY = 'test-key'
  requests = []
  failInsertInto = null
  failRemove = false
  files = new Map()
  tables = {
    journal_blocks: [card(ALICE_CARD, ALICE), card(BOB_CARD, BOB), card(DELETED_CARD, ALICE, { deleted_at: '2026-12-30T00:00:00Z' })],
    attachments: [],
    attachment_events: [],
  }
  attach(ALICE_FILE, ALICE, ALICE_CARD, 'Example.mac', 'Example ;Example\r\n quit\r\n')
  attach(BOB_FILE, BOB, BOB_CARD, 'private.txt', 'Bob only')
  console.error = () => {}
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init)
    const url = new URL(req.url)
    requests.push({ method: req.method, url })
    if (url.pathname.startsWith('/storage/v1/')) return storage(url, req.method, req)
    return database(url.pathname.replace('/rest/v1/', ''), url, req.method, req)
  }) as typeof fetch
})
afterEach(() => { globalThis.fetch = realFetch; console.error = realError })

async function connect(userId: string) {
  const [a, b] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'test', version: '1' })
  await Promise.all([buildMcpServer(userId).connect(a), client.connect(b)])
  return client
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function call(userId: string, name: string, args: Record<string, unknown>): Promise<any> {
  const client = await connect(userId)
  const result = await client.callTool({ name, arguments: args })
  await client.close()
  const text = (result.content as { text: string }[])[0].text
  try { return JSON.parse(text) } catch { return { error: text } }
}
const storageRequests = () => requests.filter(r => r.url.pathname.startsWith('/storage/'))

// ---- Reading ----

test('get_block lists the files on a card, and the lists count them', async () => {
  // A row of Bob's that points at Alice's card must not show up for Alice.
  attach(uuid(13), BOB, ALICE_CARD, 'planted.txt', 'x')
  const { block } = await call(ALICE, 'get_block', { id: ALICE_CARD })
  assert.deepEqual(block.attachments, [
    { id: ALICE_FILE, file_name: 'Example.mac', size: 25, mime_type: null, created_at: '2026-12-31T12:00:00Z' },
  ])
  assert.equal((await call(ALICE, 'list_blocks', {})).blocks[0].attachment_count, 1)
  assert.equal((await call(ALICE, 'search_blocks', { query: 'Routine', mode: 'text' })).results[0].attachment_count, 1)
})

test('get_attachment returns a routine as text, exactly as stored', async () => {
  const result = await call(ALICE, 'get_attachment', { id: ALICE_FILE })
  assert.equal(result.text, 'Example ;Example\r\n quit\r\n')
  assert.equal(result.truncated, false)
  assert.equal(result.next_offset, null)
})

test('a long text file is cut with a clear note and can be read to the end', async () => {
  const long = 'x'.repeat(49_999) + '\u{1F600}' + 'y'.repeat(60_000)
  attach(uuid(14), ALICE, ALICE_CARD, 'long.txt', long)
  let text = '', offset: number | null = 0, calls = 0
  while (offset !== null) {
    const page = await call(ALICE, 'get_attachment', { id: uuid(14), offset })
    if (calls++ === 0) {
      assert.equal(page.truncated, true)
      assert.match(page.note, /not the whole file/)
      assert.equal(page.next_offset, 49_999) // the emoji is not split
    }
    text += page.text
    offset = page.next_offset
  }
  assert.equal(text, long)
  assert.equal(calls, 3)
  assert.match((await call(ALICE, 'get_attachment', { id: uuid(14), offset: 999_999 })).error, /past the end/)
})

test('a file that is not text comes back as a short-lived link', async () => {
  attach(uuid(15), ALICE, ALICE_CARD, 'a & b.pdf', '%PDF', { mime_type: 'application/pdf' })
  const result = await call(ALICE, 'get_attachment', { id: uuid(15) })
  assert.equal(result.text, undefined)
  assert.equal(result.expires_in_seconds, 300)
  assert.equal(new URL(result.download_url).searchParams.get('download'), 'a & b.pdf')
  assert.ok(!requests.some(r => r.method === 'GET' && r.url.pathname.startsWith('/storage/')), 'the file itself is not fetched')

  // A text name does not make binary bytes into text.
  attach(uuid(16), ALICE, ALICE_CARD, 'odd.txt', new Uint8Array([0, 1, 2, 0]))
  assert.ok((await call(ALICE, 'get_attachment', { id: uuid(16) })).download_url)
})

// ---- Isolation ----

test('a user cannot read, delete, or add to what belongs to another user', async () => {
  assert.equal((await call(ALICE, 'get_attachment', { id: BOB_FILE })).error, 'attachment_not_found')
  assert.equal((await call(ALICE, 'delete_attachment', { id: BOB_FILE })).error, 'attachment_not_found')
  assert.equal((await call(ALICE, 'add_attachment', { block_id: BOB_CARD, file_name: 'a.txt', text: 'hi' })).error, 'block_not_found')
  assert.equal((await call(ALICE, 'get_block', { id: BOB_CARD })).error, 'block_not_found')
  assert.equal(storageRequests().length, 0)
  assert.equal(tables.attachments.length, 2)
  // The same id works for its owner, so the refusals above are about ownership.
  assert.equal((await call(BOB, 'get_attachment', { id: BOB_FILE })).text, 'Bob only')
})

test('a row that points into another user\'s folder is refused before storage is touched', async () => {
  const bobPath = `${BOB}/${BOB_CARD}/private.txt`
  const paths = [bobPath, `${ALICE}/../${bobPath}`, `${ALICE}/%2e%2E/${bobPath}`]
  paths.forEach((file_path, i) => attach(uuid(20 + i), ALICE, ALICE_CARD, `p${i}.txt`, 'x', { file_path }))
  attach(uuid(29), ALICE, ALICE_CARD, 'thumb.png', 'x', { thumbnail_path: bobPath })
  for (const id of [uuid(20), uuid(21), uuid(22), uuid(29)]) {
    assert.equal((await call(ALICE, 'get_attachment', { id })).error, 'attachment_path_invalid')
    assert.equal((await call(ALICE, 'delete_attachment', { id })).error, 'attachment_path_invalid')
  }
  assert.equal(storageRequests().length, 0)
  assert.ok(files.has(bobPath))
})

test('every request for attachments names the user', async () => {
  await call(ALICE, 'get_block', { id: ALICE_CARD })
  await call(ALICE, 'list_blocks', {})
  await call(ALICE, 'search_blocks', { query: 'Routine', mode: 'text' })
  await call(ALICE, 'get_attachment', { id: ALICE_FILE })
  await call(ALICE, 'delete_attachment', { id: ALICE_FILE })
  let checked = 0
  for (const { url } of requests) {
    const direct = url.pathname === '/rest/v1/attachments'
    if (!direct && !url.searchParams.get('select')?.includes('attachments(')) continue
    assert.equal(url.searchParams.get(direct ? 'user_id' : 'attachments.user_id'), `eq.${ALICE}`, url.href)
    checked++
  }
  assert.equal(checked, 7)
})

test('files on a deleted card are out of reach, as the card is', async () => {
  attach(uuid(17), ALICE, DELETED_CARD, 'old.txt', 'old')
  assert.equal((await call(ALICE, 'get_attachment', { id: uuid(17) })).error, 'attachment_not_found')
  assert.equal((await call(ALICE, 'add_attachment', { block_id: DELETED_CARD, file_name: 'a.txt', text: 'hi' })).error, 'block_not_found')
})

// ---- Adding ----

test('an added file can be read back, and its key stays in the user\'s folder', async () => {
  const text = 'Résumé\r\n quit\r\n'
  const { attachment } = await call(ALICE, 'add_attachment', { block_id: ALICE_CARD, file_name: 'Pat\'s résumé #1.mac', text })
  assert.equal(attachment.file_name, 'Pat\'s résumé #1.mac')
  assert.equal(attachment.mime_type, 'text/plain')
  assert.equal(attachment.size, Buffer.byteLength(text))
  const row = tables.attachments.find(a => a.id === attachment.id)!
  assert.equal(row.user_id, ALICE)
  assert.ok(ownsPath(ALICE, row.file_path as string))
  assert.match(row.file_path as string, /^[A-Za-z0-9._/-]+$/)
  assert.equal((await call(ALICE, 'get_attachment', { id: attachment.id })).text, text)
  assert.equal(tables.attachment_events[0].event_type, 'added')
  assert.equal(tables.attachment_events[0].filename, 'Pat\'s résumé #1.mac')

  const bytes = Buffer.from([0x89, 0x50, 0, 255])
  const image = await call(ALICE, 'add_attachment', { block_id: ALICE_CARD, file_name: 'a.png', content_base64: bytes.toString('base64') })
  const stored = tables.attachments.find(a => a.id === image.attachment.id)!
  assert.deepEqual(Buffer.from(files.get(stored.file_path as string)!), bytes)
})

test('bad uploads are refused and store nothing', async () => {
  const add = (args: Record<string, unknown>) => call(ALICE, 'add_attachment', { block_id: ALICE_CARD, file_name: 'new.txt', text: 'x', ...args })
  assert.match((await add({ file_name: '../x.txt' })).error, /without a folder/)
  assert.match((await add({ content_base64: 'eA==' })).error, /exactly one/)
  assert.match((await add({ text: undefined })).error, /exactly one/)
  assert.match((await add({ text: undefined, content_base64: 'not base64!' })).error, /not valid base64/)
  assert.match((await add({ text: 'x'.repeat(3 * 1024 * 1024 + 1) })).error, /too large/)
  assert.equal((await add({ file_name: 'example.MAC' })).existing_attachment_id, ALICE_FILE)
  for (let i = 0; i < 49; i++) attach(uuid(100 + i), ALICE, ALICE_CARD, `n${i}.txt`, 'x')
  assert.match((await add({})).error, /maximum/)
  assert.equal(storageRequests().length, 0)
})

test('a file with a secret in it is refused until the user approves it', async () => {
  const secret = 'Zx9!kLm2#pQ7'
  const args = { block_id: ALICE_CARD, file_name: 'notes.txt', text: `line one <b>\npassword: ${secret}` }
  const refused = await call(ALICE, 'add_attachment', args)
  assert.match(refused.error, /line 2/)
  assert.ok(!refused.error.includes(secret))
  const encoded = { ...args, text: undefined, content_base64: Buffer.from(args.text).toString('base64') }
  assert.match((await call(ALICE, 'add_attachment', encoded)).error, /line 2/)
  assert.equal(storageRequests().length, 0)
  assert.ok((await call(ALICE, 'add_attachment', { ...args, allow_secrets: true })).attachment)
})

test('the secret check reads every encoding that get_attachment reads', async () => {
  const text = 'caf\u00e9\npassword: Zx9!kLm2#pQ7'
  const bodies = {
    windows1252: Buffer.from(text, 'latin1'),
    utf16: Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]),
    strayNull: Buffer.from(`${text}\n\0`, 'latin1'),
    cutUtf16: Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le'), Buffer.from([1])]),
  }
  for (const [name, body] of Object.entries(bodies)) {
    const args = { block_id: ALICE_CARD, file_name: `${name}.mac`, content_base64: body.toString('base64') }
    assert.match((await call(ALICE, 'add_attachment', args)).error ?? '', /line 2/, name)
  }
  // The caller's MIME type can make a file text too.
  const typed = { block_id: ALICE_CARD, file_name: 'notes', mime_type: 'text/plain', content_base64: bodies.windows1252.toString('base64') }
  assert.match((await call(ALICE, 'add_attachment', typed)).error ?? '', /line 2/)
  assert.equal(storageRequests().length, 0)
})

test('when the row cannot be saved, the stored file is removed again', async () => {
  failInsertInto = 'attachments'
  const before = files.size
  assert.match((await call(ALICE, 'add_attachment', { block_id: ALICE_CARD, file_name: 'a.txt', text: 'hi' })).error, /could not be attached/)
  assert.equal(files.size, before)
})

// ---- Deleting ----

test('delete_attachment removes the file, its thumbnail, and the row', async () => {
  const thumb = `${ALICE}/${ALICE_CARD}/.thumbs/pic.png.jpg`
  files.set(thumb, new Uint8Array([1]))
  const row = attach(uuid(18), ALICE, ALICE_CARD, 'pic.png', 'x', { thumbnail_path: thumb })
  assert.equal((await call(ALICE, 'delete_attachment', { id: uuid(18) })).deleted.file_name, 'pic.png')
  assert.ok(!files.has(row.file_path as string) && !files.has(thumb))
  assert.deepEqual(tables.attachments.map(a => a.id), [ALICE_FILE, BOB_FILE])
  assert.equal(tables.attachment_events[0].event_type, 'deleted')
})

test('a stored file that another row still uses is kept', async () => {
  const row = attach(uuid(19), ALICE, ALICE_CARD, 'Example.mac', 'shared')
  await call(ALICE, 'delete_attachment', { id: uuid(19) })
  assert.ok(files.has(row.file_path as string))
  await call(ALICE, 'delete_attachment', { id: ALICE_FILE })
  assert.ok(!files.has(row.file_path as string))
})

test('when storage refuses the delete, the row stays', async () => {
  failRemove = true
  assert.match((await call(ALICE, 'delete_attachment', { id: ALICE_FILE })).error, /Nothing was changed/)
  assert.ok(tables.attachments.some(a => a.id === ALICE_FILE))
})

// ---- Rules ----

test('ownsPath accepts real names and refuses every way out of the folder', () => {
  for (const p of ['b/file.txt', 'b/.thumbs/a.png.jpg', 'b/100% done...txt', 'b/a..b.txt']) assert.ok(ownsPath(ALICE, `${ALICE}/${p}`), p)
  for (const p of ['../x', 'b/../../x', 'b/.%2E/x', 'b\\..\\x', 'b/..%2fx', 'b/%2e%2e%5cx', 'b/.\t./x', 'b//x', '']) {
    assert.ok(!ownsPath(ALICE, `${ALICE}/${p}`), p)
  }
  assert.ok(!ownsPath(ALICE, `${ALICE}x/file.txt`))
  assert.ok(!ownsPath(ALICE, null))
  assert.ok(!ownsPath('', '/file.txt'))
})

test('the file name decides before the MIME type, and old encodings are read', () => {
  assert.equal(textLikelihood('data.csv', 'application/vnd.ms-excel'), 'yes')
  assert.equal(textLikelihood('a.ts', 'video/mp2t'), 'yes')
  assert.equal(textLikelihood('Example.MAC', null), 'yes')
  assert.equal(textLikelihood('report.pdf', 'text/plain'), 'no')
  assert.equal(textLikelihood('README', ''), 'maybe')
  assert.equal(textLikelihood('photo.heic', 'image/heic'), 'no')
  const latin = new Uint8Array([0x63, 0x61, 0x66, 0xe9])
  assert.deepEqual(decodeText(latin, true), { text: 'café', encoding: 'windows-1252' })
  assert.equal(decodeText(latin, false), null)
  assert.equal(decodeText(new Uint8Array([0xff, 0xfe, 0x68, 0, 0x69, 0]), false)?.text, 'hi')
  assert.deepEqual(sliceText('abc', 0, 3), { part: 'abc', nextOffset: null })
})
