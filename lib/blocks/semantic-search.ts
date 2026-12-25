import type { SupabaseClient } from '@supabase/supabase-js'
import { embedQuery } from '@/lib/voyage'

export const DEFAULT_SIMILARITY_THRESHOLD = 0.28

export interface BlockMatch {
  block_id: string
  chunk_text: string
  similarity: number
}

/**
 * Finds the blocks closest in meaning to the query, best first, one row per
 * block with its best-matching chunk. Scratchpad and deleted blocks are left
 * out, and the workspace filter is applied before the limit.
 *
 * Callers pass the service-role client, so RLS does NOT protect this. The
 * userId must come from a verified session or token.
 */
export async function matchBlocks(
  svc: SupabaseClient,
  userId: string,
  query: string,
  options: { limit: number; workspaceId?: string | null; threshold?: number }
): Promise<BlockMatch[]> {
  const queryEmbedding = await embedQuery(query)
  const { data, error } = await svc.rpc('match_blocks', {
    query_embedding: JSON.stringify(queryEmbedding),
    match_user_id: userId,
    match_threshold: options.threshold ?? DEFAULT_SIMILARITY_THRESHOLD,
    match_count: options.limit,
    match_workspace_id: options.workspaceId ?? null,
  })
  if (error) throw new Error(`match_blocks failed: ${error.message}`)
  return (data ?? []) as BlockMatch[]
}
