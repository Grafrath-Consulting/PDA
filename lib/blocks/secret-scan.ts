import { DEFAULT_SCAN_RULES, findMatches, type ScanRule } from '@/lib/vault/scan'

// Looks for credentials and consumer data in a card before it is saved. Used
// by the editor and by the MCP write tools. It starts from the vault's default
// rules and adds a few for the looser way people write notes. Pure logic.
//
// This is a warning that the user can override, not a guarantee.

// The value may follow a colon, an equals sign, the word "is", or the next
// table cell, which plainText() turns into a tab.
const SEPARATOR = /(?:\s*[:=]\s*|\s+is\s+(?:now\s+)?|[ ]*\t\s*)/.source
// The patterns look ahead at the value without consuming it, because after an
// empty label the "value" is the next label: "Password: / API key: ...".
const VALUE = /["'`]?([^\s"'`]+)/.source

const CARD_RULES: ScanRule[] = [
  {
    // Unlike the vault's rule, this one takes in the body of the key, because
    // the header alone cannot tell one key from another. The body may have
    // real line breaks or written ones (\n), and END may be missing.
    id: 'private_key',
    description: 'A private key block.',
    pattern: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----(?:(?:\s|\\[nr])+(?:(?:Proc-Type|DEK-Info|Version|Comment|Hash|Charset): [^\n]*|[A-Za-z0-9+/=]{16,}(?=[\s\\-]|$)))*/.source,
  },
  {
    id: 'password_note',
    description: 'A password, secret, or key written next to its value.',
    pattern: `(?:^|[^A-Za-z0-9])(?:password|passwd|passcode|passphrase|pwd|pw|secret|api[ _-]?key|access[ _-]?token|auth[ _-]?token)(?=${SEPARATOR}${VALUE})`,
    flags: 'i',
    group: 1,
    check: 'secret_value',
  },
  {
    id: 'recovery_key',
    description: 'A recovery key or backup code.',
    // A short remark may come first: "recovery key (put into KeePass): ...".
    pattern: `(?:^|[^A-Za-z0-9])(?:recovery|backup|emergency)[ _-]?(?:key|code|phrase)s?(?:[ ]*\\([^()\\n]{0,60}\\))?(?=${SEPARATOR}${VALUE})`,
    flags: 'i',
    group: 1,
    check: 'secret_value',
  },
]

const RULES = [...DEFAULT_SCAN_RULES.rules.filter(r => r.id !== 'private_key'), ...CARD_RULES]
// Web addresses are full of long ID numbers, so the number rules skip them.
const LINK_RULES = RULES.filter(r => r.id !== 'payment_card' && r.id !== 'ssn')

export interface CardSecret {
  description: string
  line: number
  /** Identifies this secret within one editing session. It holds the secret itself: never show, log, or store it. */
  key: string
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }

function decodeEntities(text: string): string {
  return text.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|(\w{2,6}));/gi, (whole, dec, hex, name) => {
    if (name) return ENTITIES[name.toLowerCase()] ?? whole
    const code = parseInt(dec ?? hex, dec ? 10 : 16)
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole
  })
}

/** The words of stored card HTML, one line per block, without formatting, so that a bold password reads the same as a plain one. */
export function plainText(html: string): string {
  const text = html
    .replace(/\r?\n/g, '\n')
    .replace(/<\/t[dh]>/gi, '\t')
    .replace(/<\/p>(?=\t)/gi, '')
    .replace(/<br\s*\/?>|<\/(?:p|li|tr|div|pre|blockquote|h[1-6])>/gi, '\n')
    .replace(/<[^>]*>/g, '')
  return decodeEntities(text).replace(/[\u200b\ufeff]/g, '')
}

/** The addresses behind links and images, which plainText() drops, with the line each one is on. */
function linkTargets(html: string): { target: string; line: number }[] {
  const targets: { target: string; line: number }[] = []
  for (const m of Array.from(html.matchAll(/<[a-z][^>]*?\s(?:href|src)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi))) {
    const raw = decodeEntities(m[1] ?? m[2] ?? '')
    if (/^data:/i.test(raw)) continue // an embedded picture
    targets.push({ target: raw, line: plainText(html.slice(0, m.index)).split('\n').length })
  }
  return targets
}

function decodePercent(text: string): string {
  return text.replace(/(?:%[0-9a-f]{2})+/gi, run => {
    try { return decodeURIComponent(run) } catch { return run }
  })
}

// A parameter whose value is another address. No value that starts this way
// passes the secret_value check, so splitting one never cuts a secret short.
const HOLDS_ADDRESS = /^(?:[^=]*=)?(?:http|[/%]|[a-z][a-z0-9+.-]*:\/\/)/i

/**
 * The secrets in one web address. Each parameter is read by itself, because
 * the rules take a value to run on until the next space, and one that ran into
 * a "://" later in the address would be dismissed as a web address. An address
 * may hold another one, encoded, and that one is read the same way. Any other
 * decoded value stays whole, because an encoded "#" or "&" is part of it.
 */
function findInAddress(address: string, depth = 0): { rule: ScanRule; value: string }[] {
  const found: { rule: ScanRule; value: string }[] = []
  const parts = address.split(/[&?#;]/)
  const decoded = decodePercent(address)
  if (parts.length > 1) {
    for (const part of parts) found.push(...findInAddress(part, depth))
  } else if (decoded !== address && depth < 3 && HOLDS_ADDRESS.test(decoded)) {
    found.push(...findInAddress(decoded, depth + 1))
  }

  // The whole address is read too, for a password that has one of those
  // characters in it. A match that only adds the next parameter to a value
  // already found is not another secret, whether or not it is still encoded.
  const inParts = found.map(f => f.value)
  const add = (rule: ScanRule, value: string) => {
    const plain = decodePercent(value)
    if (inParts.some(p => [value, plain].some(v => v === p || (v.startsWith(p) && /[&?#;]/.test(v[p.length]))))) return
    if (!found.some(f => f.value === value)) found.push({ rule, value })
  }
  for (const rule of LINK_RULES) {
    // Decoding can put a slash or a colon in the password of a web address,
    // and the rule for those would then miss it.
    if (rule.id === 'url_with_password') {
      for (const { value } of findMatches(rule, address)) add(rule, decodePercent(value))
    }
    for (const { value } of findMatches(rule, decoded)) add(rule, value)
  }
  return found
}

/** Every secret in a card, one per value, in the order they appear. */
export function findSecrets(html: string): CardSecret[] {
  const text = plainText(html)
  const byValue = new Map<string, CardSecret>()
  const add = (rule: ScanRule, value: string, line: number) => {
    const key = value.replace(/\s+|\\[nr]/g, ' ').replace(/[.,;)]+$/, '')
    if (!byValue.has(key)) byValue.set(key, { description: rule.description, line, key })
  }
  for (const rule of RULES) {
    for (const { value, line } of findMatches(rule, text)) add(rule, value, line)
  }
  for (const { target, line } of linkTargets(html)) {
    for (const { rule, value } of findInAddress(target)) add(rule, value, line)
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
