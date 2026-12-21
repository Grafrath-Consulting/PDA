// Keyset paging for the list_blocks MCP tool. This file has no imports and
// touches no database, so the paging rules can be exercised on their own.
//
// list_blocks returns blocks in order of (updated_at, id), oldest change
// first. A cursor names the last row of a page, and the next page is every
// row that sorts after it. The id breaks ties, which matters here: a
// backfill migration updates many rows in one statement, and the update
// trigger stamps them all with the same updated_at.
//
// The timestamp travels as the exact string the database returned and is
// never parsed into a Date. Postgres keeps microseconds and a Date keeps
// milliseconds, so a round trip through Date would move the cursor back and
// repeat or skip rows that share a millisecond.

export interface BlockCursor {
  updatedAt: string
  id: string
}

// Both values are placed in a PostgREST filter string, so each must match
// its pattern exactly. Nothing else may reach the filter.
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}(?::?\d{2})?)$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function encodeCursor(cursor: BlockCursor): string {
  return Buffer.from(JSON.stringify([cursor.updatedAt, cursor.id]), 'utf8').toString('base64url')
}

/** Returns null for anything that is not a cursor this file produced. */
export function decodeCursor(raw: string): BlockCursor | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
  } catch {
    return null
  }
  if (!Array.isArray(parsed) || parsed.length !== 2) return null
  const [updatedAt, id] = parsed
  if (typeof updatedAt !== 'string' || typeof id !== 'string') return null
  if (!TIMESTAMP.test(updatedAt) || !UUID.test(id)) return null
  return { updatedAt, id }
}

/**
 * The PostgREST `or` filter for "sorts after the cursor": a later change, or
 * the same instant and a greater id. The timestamp is double-quoted because
 * it contains characters PostgREST reserves (the period and the colon).
 */
export function afterCursorFilter(cursor: BlockCursor): string {
  const ts = `"${cursor.updatedAt}"`
  return `updated_at.gt.${ts},and(updated_at.eq.${ts},id.gt.${cursor.id})`
}

/**
 * Split the rows of one query into a page and the cursor for the next one.
 * The query asks for one row more than the limit, and that extra row is how
 * we know more remain without a second query.
 */
export function takePage<T extends { updated_at: string; id: string }>(
  rows: T[],
  limit: number
): { page: T[]; nextCursor: string | null } {
  if (rows.length <= limit) return { page: rows, nextCursor: null }
  const page = rows.slice(0, limit)
  const last = page[page.length - 1]
  return { page, nextCursor: encodeCursor({ updatedAt: last.updated_at, id: last.id }) }
}
