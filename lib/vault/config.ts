import { createClient, SupabaseClient } from '@supabase/supabase-js'
import { decryptApiKey, encryptApiKey } from '@/lib/ai-key-crypto'
import type { VaultConnection } from './github'

// Server-only access to a user's vault connection. The token is encrypted at
// rest with the same AES-256-GCM scheme as the Anthropic key
// (lib/ai-key-crypto.ts). A decrypted token must never appear in a client
// response or a client component.
//
// These helpers use the service-role client, so RLS does NOT protect them.
// Every query is scoped with .eq('user_id', userId).

function getServiceClient(): SupabaseClient {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const key = process.env.SUPABASE_SECRET_KEY
  if (!url || !key) throw new Error('Missing Supabase service-role configuration')
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } })
}

/** What is safe to show the user: everything except the token. */
export interface VaultConfigSummary {
  configured: boolean
  repoOwner: string | null
  repoName: string | null
  branch: string | null
  hint: string | null
}

const EMPTY_SUMMARY: VaultConfigSummary = { configured: false, repoOwner: null, repoName: null, branch: null, hint: null }

export async function getVaultConfigSummary(userId: string): Promise<VaultConfigSummary> {
  const { data } = await getServiceClient()
    .from('user_vault_config')
    .select('repo_owner, repo_name, branch, token_hint')
    .eq('user_id', userId)
    .maybeSingle()
  if (!data) return EMPTY_SUMMARY
  return {
    configured: true,
    repoOwner: data.repo_owner,
    repoName: data.repo_name,
    branch: data.branch,
    hint: data.token_hint,
  }
}

/** The user's connection with the decrypted token, or null when none is set up. Server-side use only. */
export async function getUserVaultConnection(userId: string): Promise<VaultConnection | null> {
  const { data } = await getServiceClient()
    .from('user_vault_config')
    .select('repo_owner, repo_name, branch, encrypted_token')
    .eq('user_id', userId)
    .maybeSingle()
  if (!data?.encrypted_token) return null
  return {
    owner: data.repo_owner,
    repo: data.repo_name,
    branch: data.branch,
    token: decryptApiKey(data.encrypted_token),
  }
}

/** A display hint such as "github_pat_...xK9q". It reveals only the token's kind and last four characters. */
export function tokenHint(token: string): string {
  const prefix = /^(github_pat_|gh[pousr]_)/.exec(token)?.[1] ?? ''
  return `${prefix}...${token.slice(-4)}`
}

export async function saveVaultConnection(userId: string, conn: VaultConnection): Promise<{ ok: true; hint: string } | { ok: false }> {
  const hint = tokenHint(conn.token)
  const { error } = await getServiceClient()
    .from('user_vault_config')
    .upsert({
      user_id: userId,
      repo_owner: conn.owner,
      repo_name: conn.repo,
      branch: conn.branch,
      encrypted_token: encryptApiKey(conn.token),
      token_hint: hint,
      updated_at: new Date().toISOString(),
    }, { onConflict: 'user_id' })
  if (error) {
    console.error('[vault-config] Upsert error:', error.message)
    return { ok: false }
  }
  return { ok: true, hint }
}

export async function deleteVaultConnection(userId: string): Promise<boolean> {
  const { error } = await getServiceClient()
    .from('user_vault_config')
    .delete()
    .eq('user_id', userId)
  if (error) {
    console.error('[vault-config] Delete error:', error.message)
    return false
  }
  return true
}
