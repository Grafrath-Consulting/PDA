import { SupabaseClient } from '@supabase/supabase-js'

// Shared by every file that registers MCP tools, so all tools return results
// in one shape.

export interface ToolDeps {
  svc: SupabaseClient
  userId: string
}

export function ok(payload: unknown) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload as Record<string, unknown>,
  }
}

// `details` carries the specifics a caller needs to fix the request, such as
// the list of schema problems on a refused vault write.
export function err(message: string, details?: Record<string, unknown>) {
  const text = details
    ? JSON.stringify({ error: message, ...details }, null, 2)
    : JSON.stringify({ error: message })
  return {
    content: [{ type: 'text' as const, text }],
    isError: true,
  }
}
