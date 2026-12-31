import assert from 'node:assert/strict'
import { test } from 'node:test'
import { describeSecrets, findNewSecrets, findSecrets, plainText } from '@/lib/blocks/secret-scan'
import { createBlockFromMcp, updateBlockFromMcp } from '@/lib/blocks/save'

// Every value here is made up. Tokens are joined from parts so that no secret
// scanner mistakes this file for a leak.
const FAKE_PASSWORD = 'Xq7#m]Tz2(w'
const FAKE_GITHUB = 'ghp_' + 'a1B2'.repeat(9)

const count = (html: string) => findSecrets(html).length

test('finds a password however it is formatted', () => {
  for (const html of [
    `<p>Use the password: ${FAKE_PASSWORD}</p>`,
    `<p>Use the password: <strong>${FAKE_PASSWORD}</strong></p>`,
    `<p><strong>Password:</strong></p><p>${FAKE_PASSWORD}</p>`,
    `<p>The password is <code>${FAKE_PASSWORD}</code></p>`,
    `<p>pw = ${FAKE_PASSWORD}</p>`,
    `<table><tbody><tr><td><p>Password</p></td><td><p>${FAKE_PASSWORD}</p></td></tr></tbody></table>`,
    `<p>api key:&nbsp;${FAKE_PASSWORD}</p>`,
  ]) assert.equal(count(html), 1, html)
})

test('an empty label does not hide the one after it', () => {
  assert.equal(count(`<p>Password:</p><p>API key: ${FAKE_PASSWORD}</p>`), 1)
  assert.equal(count(`<p>pw: pw: ${FAKE_PASSWORD}</p>`), 1)
  assert.equal(count(`<p>Recovery key:</p><p>Backup code: ${FAKE_PASSWORD}</p>`), 1)
})

test('finds recovery keys and known token formats', () => {
  assert.equal(count('<p>Example emergency recovery key (put into KeePass): <strong>0ABCDEFGH1JKLMNP2QRS</strong></p>'), 1)
  assert.equal(count('<p>Backup codes: 1234-abcd-5678</p>'), 1)
  assert.equal(count(`<p>token ${FAKE_GITHUB}</p>`), 1)
  assert.equal(count('<p>SSN 219-09-9999</p>'), 1)
  assert.equal(count('<p>card 4111 1111 1111 1111</p>'), 1)
})

test('leaves ordinary notes alone', () => {
  for (const html of [
    '<p>Reset the password with Dana on 5/12.</p>',
    '<p>The password is in KeePass.</p>',
    '<p>Password: see the vault</p>',
    '<p>The secret is consistency.</p>',
    '<p>password: &lt;your-password-1&gt;</p>',
    '<p>Call 855-938-2723 about ticket 20261224.</p>',
    '<p>Set DB_PASSWORD in the .env file</p>',
    '<p>&lt;&lt;VLSMOTHR&gt;&gt; DHDDTI\'&lt;DU86733I</p>',
  ]) assert.equal(count(html), 0, html)
})

test('a finding describes the secret without showing it', () => {
  const found = findSecrets(`<p>Notes</p><p>password: ${FAKE_PASSWORD}</p>`)
  const words = describeSecrets(found).join()
  assert.match(words, /line 2/)
  assert.ok(!words.includes(FAKE_PASSWORD))
})

test('only a secret that is new to the card counts', () => {
  const old = `<p>password: ${FAKE_PASSWORD}</p>`
  assert.equal(findNewSecrets(`<p>An edit</p>${old}`, [old]).length, 0)
  assert.equal(findNewSecrets(`${old}<p>${FAKE_GITHUB}</p>`, [old]).length, 1)
  assert.equal(findNewSecrets(old, [null, undefined, '']).length, 1)
})

test('finds a secret in the address behind a link', () => {
  for (const href of [
    `https://example.test/?access_token=${FAKE_PASSWORD}`,
    `https://example.test/?a=1&amp;key=${FAKE_GITHUB}`,
    'https://sam:Zz9made-up@example.test/',
    `https://example.test/?next=${encodeURIComponent(`/x?password=${FAKE_PASSWORD}`)}`,
  ]) {
    const found = findSecrets(`<p>Notes</p><p><a href="${href}">here</a></p>`)
    assert.equal(found.length, 1, href)
    assert.equal(found[0].line, 2)
  }
  assert.equal(count('<p><a href="https://example.test/p/4111111111111111?q=100%">post</a></p>'), 0)
  assert.equal(count(`<p><img src="data:image/png;base64,${FAKE_GITHUB}"></p>`), 0)
})

test('finds a secret in a link address with encoded characters', () => {
  const token = 'Xq7mTz2wPp41'
  const back = encodeURIComponent('https://example.test/back?a=1')
  for (const href of [
    `https://example.test/?access_token=${token}&amp;redirect_uri=${back}`,
    `https://example.test/?redirect_uri=${back}&amp;access_token=${token}`,
    `https://example.test/#access_token=${token};next=${back}`,
    `https://example.test/?go=${encodeURIComponent(`https://example.test/?access_token=${token}&redirect_uri=${back}`)}`,
    `https://example.test/?access_token=${token}&amp;bad=%zz&amp;redirect_uri=${back}`,
    'https://sam:Zz9%2Fmade-up@example.test/',
    'https://sam:Zz9%3Amade%21up@example.test/',
    `https://example.test/?password=${encodeURIComponent(FAKE_PASSWORD)}&amp;next=${back}`,
  ]) assert.equal(count(`<p><a href="${href}">here</a></p>`), 1, href)

  // Another parameter may change without a new warning, but the secret may not.
  const link = (value: string, page: number) => `<p><a href="https://example.test/?access_token=${value}&amp;page=${page}">here</a></p>`
  assert.equal(findNewSecrets(link(token, 2), [link(token, 1)]).length, 0)
  assert.equal(findNewSecrets(link(token + '5', 1), [link(token, 1)]).length, 1)
  for (const mark of ['%23', '%26', '%3F', '%3B']) {
    assert.equal(findNewSecrets(link(`${token}${mark}new`, 1), [link(`${token}${mark}old`, 1)]).length, 1, mark)
    const nested = (end: string) => `<a href="https://example.test/?go=${encodeURIComponent(`https://example.test/?access_token=${token}${mark}${end}&page=1`)}">x</a>`
    assert.equal(findNewSecrets(nested('new'), [nested('old')]).length, 1, mark)
  }

  for (const href of [
    `https://example.test/login?redirect_uri=${back}&amp;page=2`,
    `https://example.test/reset-password?id=20261224&amp;next=${back}`,
    'https://example.test/search?q=100%25&amp;tab=api_key#section-12',
  ]) assert.equal(count(`<p><a href="${href}">here</a></p>`), 0, href)

  // A long or oddly encoded address must not slow the editor down.
  const start = Date.now()
  count(`<p><a href="https://example.test/?${'a=%2525263D&amp;'.repeat(3000)}">here</a></p>`)
  assert.ok(Date.now() - start < 2000)
})

test('tells one private key from another', () => {
  const pem = (body: string, end = true) =>
    ['-----BEGIN ' + 'PRIVATE KEY-----', body.repeat(12), body.repeat(8), ...(end ? ['-----END ' + 'PRIVATE KEY-----'] : [])].map(l => `<p>${l}</p>`).join('')
  const old = pem('MIIx')
  assert.equal(count(old), 1)
  assert.equal(findNewSecrets(old + '<p>An edit</p>', [old]).length, 0)
  assert.equal(findNewSecrets(old + pem('QUJD'), [old]).length, 1)
  assert.equal(findNewSecrets(pem('QUJD'), [old]).length, 1)
  const open = pem('MIIx', false)
  assert.equal(findNewSecrets(open + '<p>A later remark</p>', [open]).length, 0)
  assert.equal(findNewSecrets(old.replace(/<\/p><p>/g, '\\n'), [old]).length, 0)
})

test('reads tables and entities as text', () => {
  assert.equal(plainText('<tr><td><p>a</p></td><td><p>b &amp; c</p></td></tr>'), 'a\tb & c\t\n')
})

// ---- The MCP save path, against a stand-in for the database ----

function fakeDb(existing: Record<string, unknown> | null) {
  const writes: Record<string, unknown>[] = []
  const from = (table: string) => {
    let written: Record<string, unknown> | null = null
    const query: Record<string, unknown> = {}
    for (const name of ['select', 'eq', 'is', 'in', 'delete']) query[name] = () => query
    for (const name of ['insert', 'update']) query[name] = (row: Record<string, unknown>) => { written = row; writes.push(row); return query }
    query.maybeSingle = async () => ({ data: table === 'workspaces' ? { id: 'w' } : existing })
    query.single = async () => ({ data: { id: 'b', ...written }, error: null })
    return query
  }
  return { svc: { from } as unknown as Parameters<typeof createBlockFromMcp>[0], writes }
}

test('an assistant cannot save a new secret without approval', async () => {
  const { svc, writes } = fakeDb(null)
  const input = { userId: 'u', workspaceId: 'w', content: `Login\n\nPassword: **${FAKE_PASSWORD}**` }
  const refused = await createBlockFromMcp(svc, input)
  assert.equal(refused.ok, false)
  assert.ok(!JSON.stringify(refused).includes(FAKE_PASSWORD))
  assert.match(JSON.stringify(refused), /allow_secrets/)
  assert.equal(writes.length, 0)
  assert.equal((await createBlockFromMcp(svc, { ...input, allowSecrets: true })).ok, true)
  assert.equal(writes.length, 1)
})

test('an assistant can edit a card that already holds a secret, but not add one', async () => {
  const stored = `<p>Password: <strong>${FAKE_PASSWORD}</strong></p>`
  const { svc, writes } = fakeDb({ id: 'b', user_id: 'u', is_scratch: false, content: stored })
  assert.equal((await updateBlockFromMcp(svc, { userId: 'u', blockId: 'b', content: `Password: **${FAKE_PASSWORD}**\n\nMore` })).ok, true)
  assert.equal((await updateBlockFromMcp(svc, { userId: 'u', blockId: 'b', content: `Key ${FAKE_GITHUB}` })).ok, false)
  assert.equal((await updateBlockFromMcp(svc, { userId: 'u', blockId: 'b', status: 'archived' })).ok, true)
  assert.equal(writes.length, 2)
})
