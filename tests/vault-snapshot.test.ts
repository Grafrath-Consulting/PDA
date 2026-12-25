import assert from 'node:assert/strict'
import { afterEach, beforeEach, test } from 'node:test'
import { gzipSync } from 'node:zlib'
import { searchNotes, writeNote } from '@/lib/vault/service'
import { readTar, TarError } from '@/lib/vault/tar'
import type { VaultConnection } from '@/lib/vault/github'

// ---- A small tar writer that follows what `git archive` produces ----

function header(name: string, size: number, type: string, prefix = ''): Buffer {
  const b = Buffer.alloc(512)
  b.write(name, 0, 100, 'utf8')
  b.write('0000664\0', 100)
  b.write(size.toString(8).padStart(11, '0') + '\0', 124)
  b.write(type, 156)
  b.write('ustar\x0000', 257, 'latin1')
  b.write(prefix, 345, 155, 'utf8')
  b.fill(32, 148, 156)
  b.write(b.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0') + '\0 ', 148)
  return b
}
const pad = (body: Buffer) => Buffer.concat([body, Buffer.alloc((512 - (body.length % 512)) % 512)])
function paxRecord(key: string, value: string): Buffer {
  const rest = Buffer.byteLength(` ${key}=${value}\n`)
  let length = rest + 1
  while (String(length).length + rest !== length) length = String(length).length + rest
  return Buffer.from(`${length} ${key}=${value}\n`)
}
function file(path: string, text: string, type = '0'): Buffer {
  const body = Buffer.from(text)
  const parts: Buffer[] = []
  let name = path
  if (Buffer.byteLength(path) > 100 || /[^\x00-\x7f]/.test(path)) {
    const pax = paxRecord('path', path)
    parts.push(header('pax', pax.length, 'x'), pad(pax))
    name = 'shortened'
  }
  parts.push(header(name, body.length, type), pad(body))
  return Buffer.concat(parts)
}
function archive(files: Record<string, string>, top = 'owner-repo-abc1234'): Buffer {
  const comment = paxRecord('comment', 'a'.repeat(40))
  return Buffer.concat([
    header('pax_global_header', comment.length, 'g'), pad(comment),
    header(`${top}/`, 0, '5'),
    ...Object.entries(files).map(([path, text]) => file(`${top}/${path}`, text)),
    Buffer.alloc(1024),
  ])
}
async function* inPieces(data: Buffer, size: number) {
  for (let i = 0; i < data.length; i += size) yield data.subarray(i, i + size)
}
const LIMITS = { maxUnpackedBytes: 10_000_000, maxKeptBytes: 1_000_000 }

test('reads long, accented, and empty files whatever the chunk size', async () => {
  const long = `${'deep/'.repeat(30)}Note.md`
  const files = { [long]: 'long path', 'Caf\u00e9.md': 'caf\u00e9', 'Empty.md': '', 'Big.md': 'x'.repeat(5000), 'image.png': 'no' }
  for (const size of [1, 7, 511, 512, 513, 100_000]) {
    const found = await readTar(inPieces(archive(files), size), p => p.endsWith('.md'), LIMITS)
    assert.deepEqual(found.map(f => f.path.replace('owner-repo-abc1234/', '')), [long, 'Caf\u00e9.md', 'Empty.md', 'Big.md'])
    assert.deepEqual(found.map(f => f.text), ['long path', 'caf\u00e9', '', 'x'.repeat(5000)])
  }
})

test('skips links, and refuses a cut-off, damaged, or oversized archive', async () => {
  const link = Buffer.concat([file('t/Link.md', '', '2'), file('t/Real.md', 'yes'), Buffer.alloc(1024)])
  assert.deepEqual((await readTar(inPieces(link, 512), () => true, LIMITS)).map(f => f.path), ['t/Real.md'])

  const good = archive({ 'A.md': 'a'.repeat(3000) })
  await assert.rejects(readTar(inPieces(good.subarray(0, 3000), 512), () => true, LIMITS), TarError)
  const damaged = Buffer.from(good)
  damaged[1024] ^= 0xff
  await assert.rejects(readTar(inPieces(damaged, 512), () => true, LIMITS), TarError)
  await assert.rejects(readTar(inPieces(good, 512), () => true, { ...LIMITS, maxKeptBytes: 100 }), TarError)
  await assert.rejects(readTar(inPieces(good, 512), () => true, { ...LIMITS, maxUnpackedBytes: 100 }), TarError)
})

// ---- The service against a stand-in for GitHub ----

const realFetch = globalThis.fetch
let repos: Record<string, { sha: string; files: Record<string, string>; tokens: string[] }>
let downloads: number
let failDownloads: boolean
let written: string[]

const sha = (digit: string) => digit.repeat(40)
let connections = 0
/** A connection with its own token, so tests never share a saved copy. */
function connect(repo: string): VaultConnection {
  const token = `token-${++connections}`
  repos[repo].tokens.push(token)
  return { owner: 'Owner', repo, branch: 'main', token }
}

beforeEach(() => {
  downloads = 0
  failDownloads = false
  written = []
  repos = {
    one: { sha: sha('1'), tokens: [], files: { 'Lantern.md': 'The lantern budget is approved.', '.trash/Lantern old.md': 'lantern budget', 'pic.png': 'lantern' } },
    two: { sha: sha('2'), tokens: [], files: { 'Secret.md': 'The lantern budget is a planted secret.' } },
  }
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    const [, , , name, ...rest] = url.pathname.split('/')
    const repo = repos[name]
    const token = new Headers(init?.headers).get('Authorization')?.replace('Bearer ', '') ?? ''
    if (!repo?.tokens.includes(token)) return new Response('{}', { status: 404 })
    if (init?.method === 'PUT') {
      written.push(decodeURIComponent(rest.slice(1).join('/')))
      return Response.json({ content: { sha: 'new' }, commit: { sha: 'c' } })
    }
    if (rest[0] === 'commits') return new Response(repo.sha)
    if (rest[0] === 'tarball') {
      downloads++
      assert.equal(rest[1], repo.sha)
      if (failDownloads) return new Response('{}', { status: 500 })
      return new Response(new Uint8Array(gzipSync(archive(repo.files))))
    }
    if (rest[0] === 'git') {
      return Response.json({ tree: Object.keys(repo.files).map(path => ({ path, type: 'blob', sha: 's', size: 1 })) })
    }
    throw new Error(`Unexpected request: ${url.pathname}`)
  }) as typeof fetch
})
afterEach(() => { globalThis.fetch = realFetch })

async function found(conn: VaultConnection, query: string) {
  const result = await searchNotes(conn, query, 10)
  assert.ok(result.ok)
  return result
}

test('searches note text, leaves out hidden files, and downloads once', async () => {
  const conn = connect('one')
  assert.deepEqual((await found(conn, 'budget approved')).results.map(r => r.path), ['Lantern.md'])
  await found(conn, 'lantern')
  assert.equal(downloads, 1)
})

test('shares one download among searches that start together', async () => {
  const conn = connect('one')
  await Promise.all([found(conn, 'budget'), found(conn, 'lantern'), found(conn, 'approved')])
  assert.ok(downloads <= 1)
})

test('sees new, edited, and deleted notes as soon as the branch moves', async () => {
  const conn = connect('one')
  await found(conn, 'budget')
  repos.one = { ...repos.one, sha: sha('3'), files: { 'Fresh.md': 'A brand new walrus note.' } }
  assert.deepEqual((await found(conn, 'walrus')).results.map(r => r.path), ['Fresh.md'])
  assert.deepEqual((await found(conn, 'budget')).results, [])
})

test('keeps users apart', async () => {
  const one = connect('one')
  const two = connect('two')
  await found(two, 'lantern')
  const mine = await found(one, 'lantern budget planted secret')
  assert.ok(!JSON.stringify(mine).includes('planted secret'))
  await found(one, 'repo:Owner/two lantern')
  assert.ok(!JSON.stringify(await found(one, 'repo:Owner/two lantern')).includes('Secret.md'))

  // A token without access gets an error, even while another user's copy is in memory.
  const outsider = await searchNotes({ ...two, token: 'no-access' }, 'lantern', 10)
  assert.equal(outsider.ok, false)

  // So does a token that worked a moment ago and has been revoked.
  repos.two.tokens = []
  assert.equal((await searchNotes(two, 'lantern', 10)).ok, false)
})

test('says so when only titles could be searched, then recovers', async () => {
  const conn = connect('one')
  failDownloads = true
  const partial = await found(conn, 'lantern')
  assert.deepEqual(partial.results.map(r => r.path), ['Lantern.md'])
  assert.match(partial.note, /Only titles and paths were searched/)
  failDownloads = false
  assert.equal((await found(conn, 'approved')).results.length, 1)
})

test('finds an alias however its key is written', async () => {
  for (const key of ['"aliases": [EXC]', "'aliases': [EXC]", '  aliases: [EXC]', 'aliases : [EXC]']) {
    const conn = connect('one')
    repos.one.files['Example Company.md'] = `---\n${key}\n---\nA company.`
    assert.equal((await writeNote(conn, { path: 'EXC.md', content: 'Another note.' })).ok, false, key)
  }
})

test('refuses a new note whose title is an existing alias', async () => {
  const conn = connect('one')
  repos.one.files['Example Company (EXC).md'] = '---\naliases:\n  - EXC\n---\nA company.'
  const refused = await writeNote(conn, { path: 'exc.md', content: 'Another note.' })
  assert.equal(refused.ok, false)
  assert.deepEqual(written, [])
  const allowed = await writeNote(conn, { path: 'Unrelated.md', content: 'Another note.' })
  assert.equal(allowed.ok, true, JSON.stringify(allowed))
  assert.deepEqual(written, ['Unrelated.md'])
})
