import { createClient } from '@/lib/supabase/server'
import {
  deleteVaultConnection, getUserVaultConnection, getVaultConfigSummary, saveVaultConnection,
} from '@/lib/vault/config'
import {
  checkBranch, checkWriteAccess, getRepoInfo, validateConnectionFields, VaultGitHubError,
  type VaultConnection,
} from '@/lib/vault/github'
import { describeVault } from '@/lib/vault/service'

// The vault connection is the GitHub repository that holds the signed-in
// user's notes. Responses never include the access token: only the owner, the
// repository, the branch, and a display hint.

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

async function currentUserId(): Promise<string | null> {
  const supabase = createClient()
  const { data: { user } } = await supabase.auth.getUser()
  return user?.id ?? null
}

function gitHubFailure(e: unknown): Response {
  if (e instanceof VaultGitHubError) {
    return Response.json({ error: e.message }, { status: 400 })
  }
  console.error('[vault-config] Unexpected error:', e instanceof Error ? e.message : 'unknown')
  return Response.json({ error: 'The vault connection could not be checked.' }, { status: 500 })
}

// Confirms the connection can read the repository and branch and can write,
// then reports what PDA sees there.
async function verify(conn: VaultConnection) {
  const info = await getRepoInfo(conn)
  await checkBranch(conn)
  await checkWriteAccess(conn)
  return describeVault(conn, info.private)
}

export async function GET() {
  const userId = await currentUserId()
  if (!userId) return Response.json({ error: 'Unauthorized' }, { status: 401 })
  return Response.json(await getVaultConfigSummary(userId))
}

// Save the connection. The token is checked against GitHub before anything is
// stored. Omitting the token keeps the saved one, so the repository or branch
// can be changed without pasting the token again.
export async function PUT(request: Request) {
  const userId = await currentUserId()
  if (!userId) return Response.json({ error: 'Unauthorized' }, { status: 401 })

  let body: { repoOwner?: unknown; repoName?: unknown; branch?: unknown; token?: unknown }
  try {
    body = await request.json()
  } catch {
    return Response.json({ error: 'Invalid JSON' }, { status: 400 })
  }

  const owner = typeof body.repoOwner === 'string' ? body.repoOwner.trim() : ''
  const repo = typeof body.repoName === 'string' ? body.repoName.trim() : ''
  const branch = typeof body.branch === 'string' && body.branch.trim() ? body.branch.trim() : 'main'
  if (!owner || !repo) {
    return Response.json({ error: 'The repository owner and name are required.' }, { status: 400 })
  }
  const fieldProblem = validateConnectionFields(owner, repo, branch)
  if (fieldProblem) return Response.json({ error: fieldProblem }, { status: 400 })

  let token = typeof body.token === 'string' ? body.token.trim() : ''
  if (token && (/\s/.test(token) || token.length < 20)) {
    return Response.json({ error: 'That does not look like a GitHub access token.' }, { status: 400 })
  }
  if (!token) {
    const saved = await getUserVaultConnection(userId)
    if (!saved) return Response.json({ error: 'An access token is required.' }, { status: 400 })
    token = saved.token
  }

  const conn: VaultConnection = { owner, repo, branch, token }
  let check
  try {
    check = await verify(conn)
  } catch (e) {
    return gitHubFailure(e)
  }

  const saved = await saveVaultConnection(userId, conn)
  if (!saved.ok) return Response.json({ error: 'Failed to save the vault connection.' }, { status: 500 })

  return Response.json({ ok: true, repoOwner: owner, repoName: repo, branch, hint: saved.hint, check })
}

// Test the saved connection without changing it.
export async function POST() {
  const userId = await currentUserId()
  if (!userId) return Response.json({ error: 'Unauthorized' }, { status: 401 })

  const conn = await getUserVaultConnection(userId)
  if (!conn) return Response.json({ error: 'No vault is connected.' }, { status: 400 })

  try {
    return Response.json({ ok: true, check: await verify(conn) })
  } catch (e) {
    return gitHubFailure(e)
  }
}

export async function DELETE() {
  const userId = await currentUserId()
  if (!userId) return Response.json({ error: 'Unauthorized' }, { status: 401 })

  const removed = await deleteVaultConnection(userId)
  if (!removed) return Response.json({ error: 'Failed to remove the vault connection.' }, { status: 500 })
  return Response.json({ ok: true })
}
