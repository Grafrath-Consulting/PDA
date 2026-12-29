'use client'

import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { createClient } from '@/lib/supabase/client'
import type { Block } from '../types'

// What the user sees when a card looks like it holds a password, a key, or
// consumer data. The findings name the kind and the line, never the secret.

/** Shown in the card while background saving is paused. */
export function SecretWarning({ findings, onSave }: { findings: string[]; onSave: () => void }) {
  return (
    <div role="alert" className="mx-4 mb-1 flex items-center gap-2 rounded-md bg-amber-50 border border-amber-200 px-3 py-1.5 text-xs text-amber-800">
      <span className="flex-1">
        Not saved yet. This looks like it contains: {findings.join('; ')}
      </span>
      <button
        type="button"
        // Keep focus in the editor, so the click does not count as leaving the card
        onMouseDown={(e) => { e.preventDefault(); e.stopPropagation() }}
        onClick={onSave}
        className="flex-shrink-0 font-medium underline hover:text-amber-900"
      >
        Save anyway
      </button>
    </div>
  )
}

/** Asks before a save that the user started. */
export function SecretPrompt({ findings, onAnswer, gone, error }: {
  findings: string[]
  onAnswer: (save: boolean) => void
  /** The card has left the page, so the choice is to save or discard, and Escape does not choose. */
  gone?: boolean
  error?: string | null
}) {
  const keepEditingRef = useRef<HTMLButtonElement>(null)
  const dialogRef = useRef<HTMLDivElement>(null)
  const onAnswerRef = useRef(onAnswer)
  onAnswerRef.current = onAnswer
  const goneRef = useRef(gone)
  goneRef.current = gone

  useEffect(() => {
    // Neither button is safe to press by accident once the card is gone
    if (goneRef.current) dialogRef.current?.focus()
    else keepEditingRef.current?.focus()
    // Capture phase, so the editor's own Escape shortcut does not run
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopPropagation()
      if (!goneRef.current) onAnswerRef.current(false)
    }
    document.addEventListener('keydown', onKey, true)
    return () => document.removeEventListener('keydown', onKey, true)
  }, [])

  return createPortal(
    // React sends events from a portal to the card it came from, so stop them here
    <div
      className="fixed inset-0 bg-black/30 z-[100000] flex items-center justify-center p-4"
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
    >
      <div ref={dialogRef} tabIndex={-1} role="alertdialog" aria-modal="true" aria-labelledby="secret-prompt-title" className="outline-none bg-white rounded-xl shadow-2xl w-full max-w-sm">
        <div className="px-5 pt-5 pb-3">
          <p id="secret-prompt-title" className="text-sm font-semibold text-gray-900">{gone ? 'Save your edit with a secret in it?' : 'Save this card with a secret in it?'}</p>
          {gone && <p className="text-xs text-gray-500 mt-1">You left this card before your last edit was saved.</p>}
          <p className="text-xs text-gray-500 mt-1">It looks like it contains:</p>
          <ul className="list-disc pl-4 mt-1 text-xs text-gray-700">
            {findings.map(finding => <li key={finding}>{finding}</li>)}
          </ul>
          <p className="text-xs text-gray-500 mt-2">
            Once saved, it stays in the card&apos;s history even if you remove it later. A password manager is a safer place for it.
          </p>
          {error && <p role="alert" className="text-xs text-red-600 mt-2">{error}</p>}
        </div>
        <div className="flex items-center justify-end gap-2 px-5 py-3 border-t border-gray-100">
          <button type="button" onClick={() => onAnswer(true)} className="px-3 py-1.5 text-xs text-gray-500 hover:bg-gray-100 rounded-lg transition-colors">
            Save anyway
          </button>
          <button ref={keepEditingRef} type="button" onClick={() => onAnswer(false)} className="px-3 py-1.5 text-xs text-white bg-gray-900 hover:bg-gray-800 rounded-lg transition-colors">
            {gone ? 'Discard edit' : 'Keep editing'}
          </button>
        </div>
      </div>
    </div>,
    document.body
  )
}

// ---- Edits whose card left the page before the user answered ----
//
// Changing the workspace, a filter, or the search takes cards off the page.
// A card with an unapproved secret hands its text over here, in memory only,
// so that it is neither lost nor saved without an answer.

interface HeldEdit { block: Block; html: string; findings: string[] }

let hold: ((edit: HeldEdit) => void) | null = null

export function holdUnsavedEdit(edit: HeldEdit) {
  hold?.(edit)
}

/** Asks about held edits, one at a time. The page renders one of these. */
export function HeldEditPrompt({ onSaved }: { onSaved: (block: Block) => void }) {
  const [held, setHeld] = useState<HeldEdit[]>([])
  const [error, setError] = useState<string | null>(null)
  const busyRef = useRef(false)
  const pending = held.length > 0

  useEffect(() => {
    hold = edit => setHeld(prev => [...prev, edit])
    return () => { hold = null }
  }, [])

  useEffect(() => {
    if (!pending) return
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = '' }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [pending])

  if (!pending) return null
  const { block, html, findings } = held[0]

  async function answer(save: boolean) {
    if (busyRef.current) return
    busyRef.current = true
    try {
      if (save) {
        const { data, error: failure } = await createClient().from('journal_blocks')
          .update({ content: html, draft_content: null }).eq('id', block.id).select().single()
        if (failure || !data) { setError('Your edit could not be saved. Please try again.'); return }
        onSaved(data as Block)
        fetch('/api/ai/embed', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ blockId: block.id }) }).catch(() => {})
      }
      setError(null)
      setHeld(prev => prev.slice(1))
    } finally {
      busyRef.current = false
    }
  }

  return <SecretPrompt gone findings={findings} error={error} onAnswer={answer} />
}
