'use client'

import { useState, useEffect, useCallback } from 'react'

interface VaultCheck {
  private: boolean
  noteCount: number
  hasSchema: boolean
  hasScanRules: boolean
}

interface VaultConfig {
  configured: boolean
  repoOwner: string | null
  repoName: string | null
  branch: string | null
  hint: string | null
}

type Message = { type: 'success' | 'error'; text: string }

const inputClass = 'w-full text-sm text-gray-800 border border-[#E5E0D0] rounded-lg px-3 py-2 bg-white outline-none focus:border-amber-400 focus:ring-1 focus:ring-amber-300 transition-colors'
const btnPrimary = 'px-3 py-1.5 text-xs text-white bg-gray-900 hover:bg-gray-800 rounded-lg transition-colors disabled:opacity-40 disabled:cursor-not-allowed'
const btnSecondary = 'px-3 py-1.5 text-xs text-gray-600 hover:bg-gray-100 rounded-lg transition-colors disabled:opacity-40'

function describeCheck(check: VaultCheck): string {
  const notes = `${check.noteCount} note${check.noteCount === 1 ? '' : 's'}`
  const rules = check.hasSchema
    ? 'The vault\'s schema was found.'
    : 'The vault has no _meta/schema.yaml, so note properties will not be checked.'
  const scan = check.hasScanRules
    ? ''
    : ' The vault has no _meta/scan-rules.yaml, so PDA\'s built-in scan rules will be used.'
  return `PDA can read and write this repository. It holds ${notes}. ${rules}${scan}`
}

export function VaultSettingsPanel() {
  const [config, setConfig] = useState<VaultConfig | null>(null)
  const [loading, setLoading] = useState(true)
  const [editing, setEditing] = useState(false)
  const [owner, setOwner] = useState('')
  const [repo, setRepo] = useState('')
  const [branch, setBranch] = useState('main')
  const [token, setToken] = useState('')
  const [busy, setBusy] = useState<'save' | 'test' | 'remove' | null>(null)
  const [confirmRemove, setConfirmRemove] = useState(false)
  const [message, setMessage] = useState<Message | null>(null)
  const [isPublic, setIsPublic] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const res = await fetch('/api/user/vault-config')
      if (res.ok) {
        const data: VaultConfig = await res.json()
        setConfig(data)
        setOwner(data.repoOwner ?? '')
        setRepo(data.repoName ?? '')
        setBranch(data.branch ?? 'main')
      }
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { load() }, [load])

  const configured = config?.configured === true
  const showForm = !configured || editing

  function applyCheck(check: VaultCheck | undefined, lead: string) {
    setIsPublic(check ? !check.private : false)
    setMessage({ type: 'success', text: check ? `${lead} ${describeCheck(check)}` : lead })
  }

  async function handleSave() {
    if (!owner.trim() || !repo.trim()) return
    setBusy('save')
    setMessage(null)
    try {
      const res = await fetch('/api/user/vault-config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          repoOwner: owner.trim(),
          repoName: repo.trim(),
          branch: branch.trim() || 'main',
          // An empty token keeps the saved one.
          ...(token.trim() ? { token: token.trim() } : {}),
        }),
      })
      const data = await res.json()
      if (res.ok) {
        setConfig({ configured: true, repoOwner: data.repoOwner, repoName: data.repoName, branch: data.branch, hint: data.hint })
        setToken('')
        setEditing(false)
        applyCheck(data.check, 'Vault connected.')
      } else {
        setMessage({ type: 'error', text: data.error ?? 'Failed to save the vault connection.' })
      }
    } catch {
      setMessage({ type: 'error', text: 'Network error.' })
    } finally {
      setBusy(null)
    }
  }

  async function handleTest() {
    setBusy('test')
    setMessage(null)
    try {
      const res = await fetch('/api/user/vault-config', { method: 'POST' })
      const data = await res.json()
      if (res.ok) {
        applyCheck(data.check, 'Connection successful.')
      } else {
        setMessage({ type: 'error', text: data.error ?? 'Test failed.' })
      }
    } catch {
      setMessage({ type: 'error', text: 'Network error.' })
    } finally {
      setBusy(null)
    }
  }

  async function handleRemove() {
    setBusy('remove')
    setMessage(null)
    try {
      const res = await fetch('/api/user/vault-config', { method: 'DELETE' })
      if (!res.ok) {
        setMessage({ type: 'error', text: 'Failed to disconnect the vault. Please try again.' })
        return
      }
      setConfig({ configured: false, repoOwner: null, repoName: null, branch: null, hint: null })
      setOwner('')
      setRepo('')
      setBranch('main')
      setToken('')
      setEditing(false)
      setIsPublic(false)
      setMessage({ type: 'success', text: 'Vault disconnected. The repository itself was not changed.' })
    } finally {
      setBusy(null)
      setConfirmRemove(false)
    }
  }

  function cancelEdit() {
    setEditing(false)
    setToken('')
    setOwner(config?.repoOwner ?? '')
    setRepo(config?.repoName ?? '')
    setBranch(config?.branch ?? 'main')
  }

  return (
    <div className="space-y-4">
      <p className="text-xs text-gray-500">
        A vault is a GitHub repository of Markdown notes, such as an Obsidian vault.
        Connecting one lets assistants that use your MCP connection read, search, and
        write notes there. The connection is yours alone: your access token is
        encrypted, and it is never shown again or exposed to other users.
      </p>

      {loading ? (
        <div className="text-xs text-gray-400">Loading...</div>
      ) : showForm ? (
        <div className="space-y-2">
          <div className="flex gap-2">
            <div className="flex-1">
              <label className="text-xs text-gray-500 block mb-1">Repository owner</label>
              <input
                type="text"
                value={owner}
                onChange={(e) => setOwner(e.target.value)}
                placeholder="your-github-name"
                autoComplete="off"
                className={inputClass}
              />
            </div>
            <div className="flex-1">
              <label className="text-xs text-gray-500 block mb-1">Repository name</label>
              <input
                type="text"
                value={repo}
                onChange={(e) => setRepo(e.target.value)}
                placeholder="my-vault"
                autoComplete="off"
                className={inputClass}
              />
            </div>
          </div>
          <div>
            <label className="text-xs text-gray-500 block mb-1">Branch</label>
            <input
              type="text"
              value={branch}
              onChange={(e) => setBranch(e.target.value)}
              placeholder="main"
              autoComplete="off"
              className={inputClass}
            />
          </div>
          <div>
            <label className="text-xs text-gray-500 block mb-1">
              Access token{configured ? ' (leave blank to keep the saved token)' : ''}
            </label>
            <input
              type="password"
              value={token}
              onChange={(e) => setToken(e.target.value)}
              placeholder={configured ? config?.hint ?? 'github_pat_...' : 'github_pat_...'}
              autoComplete="off"
              className={inputClass}
              onKeyDown={(e) => { if (e.key === 'Enter') handleSave() }}
            />
          </div>
          <p className="text-[11px] text-gray-400">
            Use a GitHub fine-grained token that is limited to this one repository, with
            the Contents permission set to Read and write. Create one at{' '}
            <a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noopener noreferrer" className="underline hover:text-gray-600 transition-colors">
              github.com/settings/personal-access-tokens
            </a>
            . PDA checks the token against GitHub before saving it.
          </p>
          <div className="flex items-center gap-2">
            <button
              onClick={handleSave}
              disabled={busy !== null || !owner.trim() || !repo.trim() || (!configured && !token.trim())}
              className={btnPrimary}
            >
              {busy === 'save' ? 'Checking...' : 'Test and save'}
            </button>
            {editing && (
              <button onClick={cancelEdit} disabled={busy !== null} className={btnSecondary}>
                Cancel
              </button>
            )}
          </div>
        </div>
      ) : (
        <div className="space-y-2">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <span className="text-sm text-gray-700">Repository:</span>
              <code className="text-xs bg-gray-50 px-2 py-0.5 rounded text-gray-600">{config?.repoOwner}/{config?.repoName}</code>
            </div>
            <div className="flex items-center gap-2">
              <span className="text-sm text-gray-700">Branch:</span>
              <code className="text-xs bg-gray-50 px-2 py-0.5 rounded text-gray-600">{config?.branch}</code>
            </div>
            <div className="flex items-center gap-2">
              <span className="text-sm text-gray-700">Token:</span>
              <code className="text-xs bg-gray-50 px-2 py-0.5 rounded text-gray-600">{config?.hint}</code>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <button onClick={handleTest} disabled={busy !== null} className={btnPrimary}>
              {busy === 'test' ? 'Testing...' : 'Test connection'}
            </button>
            <button onClick={() => { setEditing(true); setMessage(null) }} disabled={busy !== null} className={btnSecondary}>
              Change
            </button>
            {confirmRemove ? (
              <>
                <button onClick={handleRemove} disabled={busy !== null} className="px-3 py-1.5 text-xs text-white bg-red-500 hover:bg-red-600 rounded-lg transition-colors disabled:opacity-40">
                  {busy === 'remove' ? 'Disconnecting...' : 'Confirm disconnect'}
                </button>
                <button onClick={() => setConfirmRemove(false)} disabled={busy !== null} className={btnSecondary}>
                  Cancel
                </button>
              </>
            ) : (
              <button onClick={() => setConfirmRemove(true)} disabled={busy !== null} className="px-3 py-1.5 text-xs text-red-500 hover:bg-red-50 rounded-lg transition-colors disabled:opacity-40">
                Disconnect
              </button>
            )}
          </div>
        </div>
      )}

      {message && (
        <p className={`text-xs ${message.type === 'success' ? 'text-green-600' : 'text-red-500'}`}>
          {message.text}
        </p>
      )}

      {isPublic && (
        <p className="text-xs text-red-500">
          This repository is public. Anyone on the internet can read the notes in it.
          Make it private on GitHub unless that is what you intend.
        </p>
      )}
    </div>
  )
}
