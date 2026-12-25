import { createClient } from '@/lib/supabase/server'
import { createClient as createServiceClient } from '@supabase/supabase-js'
import { DEFAULT_SIMILARITY_THRESHOLD, matchBlocks } from '@/lib/blocks/semantic-search'

function getServiceSupabase() {
  return createServiceClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SECRET_KEY!
  )
}

export async function POST(request: Request) {
  const supabase = createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 })

  if (!process.env.VOYAGE_API_KEY) {
    return Response.json({ ok: false, error: 'embedding_not_configured' })
  }

  let query: string, threshold: number, limit: number, workspaceId: string | null
  try {
    const body = await request.json()
    query = body?.query
    if (!query || typeof query !== 'string' || !query.trim()) {
      return Response.json({ error: 'Missing query' }, { status: 400 })
    }
    threshold = body?.threshold ?? DEFAULT_SIMILARITY_THRESHOLD
    limit = body?.limit ?? 20
    workspaceId = body?.workspaceId ?? null
  } catch {
    return Response.json({ error: 'Invalid JSON' }, { status: 400 })
  }

  try {
    const svc = getServiceSupabase()
    const matches = await matchBlocks(svc, user.id, query.trim(), { limit, workspaceId, threshold })

    if (matches.length === 0) {
      return Response.json({ results: [], scores: {} })
    }

    const blockIds = matches.map(m => m.block_id)

    // Fetch full block rows
    let blockQuery = svc
      .from('journal_blocks')
      .select('*')
      .in('id', blockIds)
      .eq('user_id', user.id)
      .eq('is_scratch', false)
      .is('deleted_at', null)

    if (workspaceId) {
      blockQuery = blockQuery.eq('workspace_id', workspaceId)
    }

    const { data: blocks } = await blockQuery

    // Preserve similarity ranking
    const blockMap = new Map((blocks ?? []).map(b => [b.id, b]))
    const results = blockIds
      .map(id => blockMap.get(id))
      .filter(Boolean)

    const scores: Record<string, number> = {}
    const matchedChunks: Record<string, string> = {}
    for (const { block_id, chunk_text, similarity } of matches) {
      scores[block_id] = similarity
      if (chunk_text) matchedChunks[block_id] = chunk_text
    }

    return Response.json({ results, scores, matchedChunks })
  } catch (err) {
    console.error('[ai-search] Error:', err)
    return Response.json({ error: 'Search failed' }, { status: 500 })
  }
}
