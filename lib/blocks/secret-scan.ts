import { DEFAULT_SCAN_RULES, findMatches, type ScanRule } from '@/lib/vault/scan'

// Looks for credentials and consumer data in a card before it is saved. Used
// by the editor and by the MCP write tools. It starts from the vault's default
// rules and adds a few for the looser way people write notes. Pure logic.
//
// This is a warning that the user can override, not a guarantee.

// The value may follow a colon, an equals sign, the word "is", or the next
// table cell, which plainText() turns into a tab.
const SEPARATOR = /(?:\s*[:=]\s*|\s+is\s+(?:now\s+)?|[ ]*\t\s*)/.source
const VALUE = /["'`]?([^\s"'`]+)/.source

const CARD_RULES: ScanRule[] = [
  {
    id: 'password_note',
    description: 'A password, secret, or key written next to its value.',
    pattern: `(?:^|[^A-Za-z0-9])(?:password|passwd|passcode|passphrase|pwd|pw|secret|api[ _-]?key|access[ _-]?token|auth[ _-]?token)${SEPARATOR}${VALUE}`,
    flags: 'i',
    group: 1,
    check: 'secret_value',
  },
  {
    id: 'recovery_key',
    description: 'A recovery key or backup code.',
    // A short remark may come first: "recovery key (put into KeePass): ...".
    pattern: `(?:^|[^A-Za-z0-9])(?:recovery|backup|emergency)[ _-]?(?:key|code|phrase)s?(?:[ ]*\\([^()\\n]{0,60}\\))?${SEPARATOR}${VALUE}`,
    flags: 'i',
    group: 1,
    check: 'secret_value',
  },
]

const RULES = [...DEFAULT_SCAN_RULES.rules, ...CARD_RULES]

export interface CardSecret {
  description: string
  line: number
  /** Identifies this secret within one editing session. It holds the secret itself: never show, log, or store it. */
  key: string
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }

/** The words of stored card HTML, one line per block, without formatting, so that a bold password reads the same as a plain one. */
export function plainText(html: string): string {
  return html
    .replace(/\r?\n/g, '\n')
    .replace(/<\/t[dh]>/gi, '\t')
    .replace(/<\/p>(?=\t)/gi, '')
    .replace(/<br\s*\/?>|<\/(?:p|li|tr|div|pre|blockquote|h[1-6])>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|(\w{2,6}));/gi, (whole, dec, hex, name) => {
      if (name) return ENTITIES[name.toLowerCase()] ?? whole
      const code = parseInt(dec ?? hex, dec ? 10 : 16)
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole
    })
    .replace(/[\u200b\ufeff]/g, '')
}

/** Every secret in a card, one per value, in the order they appear. */
export function findSecrets(html: string): CardSecret[] {
  const text = plainText(html)
  const byValue = new Map<string, CardSecret>()
  for (const rule of RULES) {
    for (const { value, line } of findMatches(rule, text)) {
      const key = value.replace(/[.,;)]+$/, '')
      if (!byValue.has(key)) byValue.set(key, { description: rule.description, line, key })
    }
  }
  return Array.from(byValue.values()).sort((a, b) => a.line - b.line)
}

/**
 * The secrets in `html` that are not already in any of the `known` versions of
 * the card, so an old secret does not get in the way of an unrelated edit.
 */
export function findNewSecrets(html: string, known: (string | null | undefined)[]): CardSecret[] {
  try {
    const found = findSecrets(html)
    if (found.length === 0) return found
    const old = new Set(known.flatMap(k => k ? findSecrets(k).map(s => s.key) : []))
    return found.filter(s => !old.has(s.key))
  } catch (e) {
    // A fault in this check must never cost the user their text.
    console.error('[secret-scan] The check failed:', e instanceof Error ? e.name : 'unknown error')
    return []
  }
}

/** The findings in words, without the secrets: "A GitHub access token (line 3)". */
export function describeSecrets(secrets: CardSecret[]): string[] {
  return Array.from(new Set(secrets.map(s => `${s.description.replace(/\.$/, '')} (line ${s.line})`)))
}
