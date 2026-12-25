import assert from 'node:assert/strict'
import { test } from 'node:test'
import { NextRequest } from 'next/server'

process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://localhost:1'
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'test'

/** Where a signed-out visitor to `path` is sent. No cookies, so nothing is fetched. */
async function sentTo(path: string): Promise<URL> {
  const { middleware } = await import('../middleware')
  const res = await middleware(new NextRequest(`http://localhost:3000${path}`))
  return new URL(res.headers.get('location')!)
}

test('a card link survives sign-in', async () => {
  const url = await sentTo('/?card=abc-123')
  assert.equal(url.pathname, '/login')
  assert.equal(url.searchParams.get('next'), '/?card=abc-123')
  // The card belongs to the return address, not to the login page.
  assert.deepEqual(Array.from(url.searchParams.keys()), ['next'])
})

test('several parameters and encoded text survive sign-in', async () => {
  const url = await sentTo('/?card=abc&q=a%26b')
  assert.equal(url.searchParams.get('next'), '/?card=abc&q=a%26b')
})

test('a plain visit returns to the home page', async () => {
  assert.equal((await sentTo('/')).searchParams.get('next'), '/')
})
