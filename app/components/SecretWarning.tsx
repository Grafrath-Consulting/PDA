'use client'

import { useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'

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
export function SecretPrompt({ findings, onAnswer }: { findings: string[]; onAnswer: (save: boolean) => void }) {
  const keepEditingRef = useRef<HTMLButtonElement>(null)
  const onAnswerRef = useRef(onAnswer)
  onAnswerRef.current = onAnswer

  useEffect(() => {
    keepEditingRef.current?.focus()
    // Capture phase, so the editor's own Escape shortcut does not run
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopPropagation()
      onAnswerRef.current(false)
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
      <div role="alertdialog" aria-modal="true" aria-labelledby="secret-prompt-title" className="bg-white rounded-xl shadow-2xl w-full max-w-sm">
        <div className="px-5 pt-5 pb-3">
          <p id="secret-prompt-title" className="text-sm font-semibold text-gray-900">Save this card with a secret in it?</p>
          <p className="text-xs text-gray-500 mt-1">It looks like it contains:</p>
          <ul className="list-disc pl-4 mt-1 text-xs text-gray-700">
            {findings.map(finding => <li key={finding}>{finding}</li>)}
          </ul>
          <p className="text-xs text-gray-500 mt-2">
            Once saved, it stays in the card&apos;s history even if you remove it later. A password manager is a safer place for it.
          </p>
        </div>
        <div className="flex items-center justify-end gap-2 px-5 py-3 border-t border-gray-100">
          <button type="button" onClick={() => onAnswer(true)} className="px-3 py-1.5 text-xs text-gray-500 hover:bg-gray-100 rounded-lg transition-colors">
            Save anyway
          </button>
          <button ref={keepEditingRef} type="button" onClick={() => onAnswer(false)} className="px-3 py-1.5 text-xs text-white bg-gray-900 hover:bg-gray-800 rounded-lg transition-colors">
            Keep editing
          </button>
        </div>
      </div>
    </div>,
    document.body
  )
}
