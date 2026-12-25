import assert from 'node:assert/strict'
import { test } from 'node:test'
import { prepareNote, searchPaths, searchText } from '@/lib/vault/text-search'

const notes = [
  { path: 'Projects/Lantern/Lantern.md', text: 'Lantern is a billing tool.\n\nThe work was paused on 2026-10-27 to save money.' },
  { path: 'People/Ada Example.md', text: 'Ada runs invoicing at Example Co. Ada likes the SwervePay portal.' },
  { path: 'Notes/list_blocks design.md', text: 'The list_blocks tool pages by updated_at. See repo:example for more.' },
  { path: 'Notes/Garden.md', text: 'Tomatoes need sun. The report on soil is long. Work in spring.' },
  { path: 'Notes/Caf\u00e9 visit.md', text: 'The caf\u00e9 in Z\u00fcrich was closed.' },
].map(prepareNote)

const paths = (query: string, limit = 10) => searchText(notes, query, limit).map(r => r.path)

test('finds a note from a question that shares only some of its words', () => {
  assert.equal(paths('Why did we pause the Lantern work?')[0], 'Projects/Lantern/Lantern.md')
})

test('matches common endings both ways', () => {
  assert.ok(paths('invoices').includes('People/Ada Example.md'))
  assert.ok(paths('pausing').includes('Projects/Lantern/Lantern.md'))
})

test('does not match a short word inside an unrelated longer one', () => {
  assert.ok(!searchText([prepareNote({ path: 'a.md', text: 'port' }), notes[3]], 'port', 10).some(r => r.path === 'Notes/Garden.md'))
})

test('falls back to the middle of a word when nothing starts with it', () => {
  assert.deepEqual(paths('wervepay'), ['People/Ada Example.md'])
})

test('treats a colon as plain text and keeps names with punctuation whole', () => {
  assert.equal(paths('repo:example')[0], 'Notes/list_blocks design.md')
  assert.equal(paths('list_blocks')[0], 'Notes/list_blocks design.md')
})

test('requires a quoted phrase', () => {
  assert.deepEqual(paths('"tomatoes need sun"'), ['Notes/Garden.md'])
  assert.deepEqual(paths('"sun need tomatoes" garden soil'), [])
})

test('requires a quoted phrase in a title match too', () => {
  const titled = [
    { path: 'Approved budget.md', text: 'Unrelated.' },
    { path: 'Budget approved.md', text: 'Unrelated.' },
  ].map(prepareNote)
  assert.deepEqual(searchText(titled, '"budget approved"', 5).map(r => r.path), ['Budget approved.md'])
  assert.deepEqual(searchPaths(titled.map(n => n.path), '"budget approved"'), ['Budget approved.md'])
  assert.equal(searchText(titled, 'budget approved', 5).length, 2)
})

test('returns nothing when no note covers the query', () => {
  assert.deepEqual(paths('quarterly submarine inspection'), [])
  assert.deepEqual(paths('quarterly submarine inspection work'), [])
})

test('handles accented text', () => {
  assert.equal(paths('caf\u00e9')[0], 'Notes/Caf\u00e9 visit.md')
  assert.equal(paths('Z\u00fcrich')[0], 'Notes/Caf\u00e9 visit.md')
})

test('puts title matches first, shortest title first, and honors the limit', () => {
  const list = ['a/PDA README.md', 'a/PDA.md', 'a/Other.md']
  assert.deepEqual(searchPaths(list, 'pda'), ['a/PDA.md', 'a/PDA README.md'])
  assert.equal(paths('the', 2).length <= 2, true)
})

test('shows the passage that matched', () => {
  const hit = searchText(notes, 'paused save money', 1)[0]
  assert.equal(hit.matched, 'content')
  assert.match(hit.fragments![0], /paused on 2026-10-27/)
})

test('ranks words that stand side by side above the same words scattered', () => {
  const pair = [
    { path: 'Scattered.md', text: 'The report came. The states agreed. Report states, states report, a report on states.' },
    { path: 'Together.md', text: `${'Filler text here. '.repeat(20)}And the **report** states that the work is done.` },
  ].map(prepareNote)
  assert.equal(searchText(pair, 'and the report states that the', 5)[0].path, 'Together.md')
  assert.doesNotThrow(() => searchText(pair, 'a.b*c (x) [y] \\\\ $1^2 {3}', 5))
})
