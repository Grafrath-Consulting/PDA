import { parse as parseYaml } from 'yaml'

// Scans note content for things that must never be committed to a vault:
// credentials and consumer data. The rules come from the vault's own
// `_meta/scan-rules.yaml`; DEFAULT_SCAN_RULES below is the fallback for a
// vault that has no such file. Pure logic, no network.
//
// A finding never carries the matched text. Reports name the rule and the
// line, so a secret is not echoed back through a tool result or a log.

type ScanCheck = 'luhn' | 'ssn' | 'secret_value'

export interface ScanRule {
  id: string
  description: string
  pattern: string
  flags?: string
  group?: number
  check?: ScanCheck
}

export interface ScanAllow {
  rule: string
  path: string
  text?: string
}

export interface ScanRules {
  rules: ScanRule[]
  skip_paths: string[]
  allow: ScanAllow[]
}

export interface ScanFinding {
  rule: string
  description: string
  line: number
}

export class VaultScanRulesError extends Error {}

// The bundled default: a copy of the rules in the reference vault's
// _meta/scan-rules.yaml. Patterns are written as regex literals so they read
// the same as in the YAML file, without a second layer of string escaping.
export const DEFAULT_SCAN_RULES: ScanRules = {
  rules: [
    {
      id: 'private_key',
      description: 'A private key block.',
      pattern: /-----BEGIN (RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY( BLOCK)?-----/.source,
    },
    {
      id: 'aws_access_key',
      description: 'An AWS access key ID.',
      pattern: /\b(AKIA|ASIA)[0-9A-Z]{16}\b/.source,
    },
    {
      id: 'github_token',
      description: 'A GitHub access token.',
      pattern: /\b(gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,})/.source,
    },
    {
      id: 'anthropic_key',
      description: 'An Anthropic API key.',
      pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}/.source,
    },
    {
      id: 'openai_key',
      description: 'An OpenAI API key.',
      pattern: /\bsk-(proj-|svcacct-)?[A-Za-z0-9_-]{32,}/.source,
    },
    {
      id: 'slack_token',
      description: 'A Slack token.',
      pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}/.source,
    },
    {
      id: 'stripe_key',
      description: 'A Stripe secret or restricted key.',
      pattern: /\b(sk|rk)_(live|test)_[A-Za-z0-9]{16,}/.source,
    },
    {
      id: 'google_api_key',
      description: 'A Google API key.',
      pattern: /\bAIza[0-9A-Za-z_-]{35}\b/.source,
    },
    {
      id: 'jwt',
      description: 'A JSON Web Token, such as a Supabase service key.',
      pattern: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/.source,
    },
    {
      id: 'url_with_password',
      description: 'A URL or connection string with an embedded password.',
      // A plain string here: a regex literal would escape the slashes, and
      // the pattern should stay byte-identical to the YAML file's.
      pattern: '\\b[a-z][a-z0-9+.-]*://[^\\s:/@]+:([^\\s:/@]+)@[^\\s/]+',
      flags: 'i',
    },
    {
      id: 'password_assignment',
      description: 'A password, secret, or key written next to its value.',
      // The name may be part of a longer one, such as db_password or
      // aws_secret_access_key, so the pattern does not use word boundaries.
      pattern: /(?:^|[^A-Za-z0-9])(password|passwd|pwd|passphrase|secret|api[ _-]?key|access[ _-]?token|auth[ _-]?token)[A-Za-z0-9_]*["']?\s*[:=]\s*["'`]?([^\s"'`]+)/.source,
      flags: 'i',
      group: 2,
      check: 'secret_value',
    },
    {
      id: 'ssn',
      description: 'A Social Security number.',
      pattern: /\b\d{3}-\d{2}-\d{4}\b/.source,
      check: 'ssn',
    },
    {
      id: 'payment_card',
      description: 'A payment card number.',
      pattern: /\b\d(?:[ -]?\d){12,18}\b/.source,
      check: 'luhn',
    },
  ],
  // Nothing is skipped by default: the rules file is scanned too, and so is
  // .obsidian, because a plugin can store an API key in its settings.
  skip_paths: [],
  allow: [],
}

const KNOWN_CHECKS: ScanCheck[] = ['luhn', 'ssn', 'secret_value']

/** Parses the text of a vault's `_meta/scan-rules.yaml`. Throws VaultScanRulesError when it is unusable. */
export function parseScanRules(yamlText: string): ScanRules {
  let raw: unknown
  try {
    raw = parseYaml(yamlText)
  } catch (e) {
    throw new VaultScanRulesError(`_meta/scan-rules.yaml is not valid YAML: ${e instanceof Error ? e.message.split('\n')[0] : 'unknown error'}`)
  }
  const root = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}

  // The rules file is a safety net, so it is read strictly. Anything this
  // parser does not understand rejects the whole file, which blocks writes,
  // instead of being dropped and leaving the scan quietly weaker than its
  // author meant.
  if (!Array.isArray(root.rules) || root.rules.length === 0) {
    throw new VaultScanRulesError('_meta/scan-rules.yaml defines no rules. "rules" must be a list with at least one rule.')
  }

  const rules: ScanRule[] = []
  root.rules.forEach((entry: unknown, index: number) => {
    const where = `Rule ${index + 1} in _meta/scan-rules.yaml`
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new VaultScanRulesError(`${where} is not a set of fields.`)
    }
    const r = entry as Record<string, unknown>
    if (typeof r.id !== 'string' || r.id.trim().length === 0) {
      throw new VaultScanRulesError(`${where} has no "id", or its "id" is not text.`)
    }
    const name = `The scan rule "${r.id}" in _meta/scan-rules.yaml`
    if (typeof r.pattern !== 'string' || r.pattern.length === 0) {
      throw new VaultScanRulesError(`${name} has no "pattern", or its "pattern" is not text.`)
    }
    if (r.description !== undefined && typeof r.description !== 'string') {
      throw new VaultScanRulesError(`${name} has a "description" that is not text.`)
    }

    // "i" is the only flag the rules file supports. Any other flag would
    // change what the pattern matches, so it is refused, not ignored.
    if (r.flags !== undefined && (typeof r.flags !== 'string' || /[^i]/.test(r.flags))) {
      throw new VaultScanRulesError(`${name} uses flags other than "i". Only "i" (ignore case) is supported.`)
    }
    const flags = typeof r.flags === 'string' && r.flags.length > 0 ? 'i' : undefined

    let groupCount: number
    try {
      new RegExp(r.pattern, flags ? 'gi' : 'g')
      // Matching the pattern-or-nothing against an empty string always
      // succeeds, and the result's length gives the number of capture groups.
      groupCount = new RegExp(`${r.pattern}|`).exec('')!.length - 1
    } catch {
      throw new VaultScanRulesError(`${name} has a pattern that does not compile.`)
    }

    if (r.group !== undefined) {
      if (typeof r.group !== 'number' || !Number.isInteger(r.group) || r.group < 0) {
        throw new VaultScanRulesError(`${name} has a "group" that is not a whole number of zero or more.`)
      }
      if (r.group > groupCount) {
        throw new VaultScanRulesError(`${name} names capture group ${r.group}, but its pattern has only ${groupCount}.`)
      }
    }

    if (r.check !== undefined && (typeof r.check !== 'string' || !KNOWN_CHECKS.includes(r.check as ScanCheck))) {
      throw new VaultScanRulesError(`${name} uses an unknown check. The known checks are: ${KNOWN_CHECKS.join(', ')}.`)
    }

    rules.push({
      id: r.id,
      description: typeof r.description === 'string' ? r.description : r.id,
      pattern: r.pattern,
      flags,
      group: r.group as number | undefined,
      check: r.check as ScanCheck | undefined,
    })
  })

  const skip_paths = Array.isArray(root.skip_paths) ? root.skip_paths.filter((p): p is string => typeof p === 'string') : []
  const allow: ScanAllow[] = []
  for (const entry of Array.isArray(root.allow) ? root.allow : []) {
    if (entry === null || typeof entry !== 'object') continue
    const a = entry as Record<string, unknown>
    if (typeof a.rule !== 'string' || typeof a.path !== 'string') continue
    allow.push({ rule: a.rule, path: a.path, text: a.text === undefined ? undefined : String(a.text) })
  }
  return { rules, skip_paths, allow }
}

/** Matches a vault path against an exact path or a `folder/**` pattern. */
export function pathMatches(pattern: string, path: string): boolean {
  if (pattern.endsWith('/**')) {
    const prefix = pattern.slice(0, -2) // keeps the trailing slash
    return path.startsWith(prefix)
  }
  return pattern === path
}

export function passesLuhn(text: string): boolean {
  const digits = text.replace(/\D/g, '')
  if (digits.length < 13 || digits.length > 19) return false
  let sum = 0
  let double = false
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48
    if (double) {
      d *= 2
      if (d > 9) d -= 9
    }
    sum += d
    double = !double
  }
  return sum % 10 === 0
}

export function isPlausibleSsn(text: string): boolean {
  const m = /^(\d{3})-(\d{2})-(\d{4})$/.exec(text)
  if (!m) return false
  const area = Number(m[1])
  if (area === 0 || area === 666 || area >= 900) return false
  if (m[2] === '00' || m[3] === '0000') return false
  return true
}

// The `secret_value` check: the value next to a word like "password" looks
// like a real secret, not prose or a pointer. This follows, step for step,
// the definition in the header of the vault's _meta/scan-rules.yaml, which
// the local Python scanner implements too. Change all three together.
//
//   1. Strip any trailing . , ; ) characters.
//   2. It has eight or more characters.
//   3. It has at least one letter and at least one digit.
//   4. It does not start with [ < { $ % ~ * or / or the letters http, in
//      upper or lower case.
//   5. It contains no backslash and no :// so a file path or a URL is not
//      mistaken for a secret. A plain / is allowed, because real keys
//      contain it.
export function looksLikeSecretValue(raw: string): boolean {
  const value = raw.replace(/[.,;)]+$/, '')
  if (value.length < 8) return false
  if (!/[A-Za-z]/.test(value) || !/\d/.test(value)) return false
  if (/^([[<{$%~*/]|http)/i.test(value)) return false
  if (value.includes('\\') || value.includes('://')) return false
  return true
}

function runCheck(check: ScanCheck | undefined, value: string): boolean {
  switch (check) {
    case 'luhn': return passesLuhn(value)
    case 'ssn': return isPlausibleSsn(value)
    case 'secret_value': return looksLikeSecretValue(value)
    default: return true
  }
}

/** True when the vault's rules say this path is never scanned. */
export function isScanSkipped(rules: ScanRules, path: string): boolean {
  return rules.skip_paths.some(pattern => pathMatches(pattern, path))
}

/**
 * Scans one file's content. Returns one finding per rule per line, in line
 * order. The line is the one where the tested value starts. The matched text
 * is deliberately not part of a finding.
 */
export function scanContent(rules: ScanRules, path: string, content: string): ScanFinding[] {
  if (isScanSkipped(rules, path)) return []

  const lineStarts: number[] = [0]
  for (let i = 0; i < content.length; i++) {
    if (content.charCodeAt(i) === 10) lineStarts.push(i + 1)
  }
  const lineOf = (index: number): number => {
    let lo = 0
    let hi = lineStarts.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (lineStarts[mid] <= index) lo = mid
      else hi = mid - 1
    }
    return lo + 1
  }

  const findings: ScanFinding[] = []
  const seen = new Set<string>()
  for (const rule of rules.rules) {
    // The d flag records where each capture group starts, which the line
    // number below needs.
    const re = new RegExp(rule.pattern, rule.flags?.includes('i') ? 'dgi' : 'dg')
    let match: RegExpExecArray | null
    while ((match = re.exec(content)) !== null) {
      if (match[0].length === 0) {
        re.lastIndex++
        continue
      }
      const value = rule.group !== undefined ? match[rule.group] ?? '' : match[0]
      if (!runCheck(rule.check, value)) continue

      const allowed = rules.allow.some(a =>
        a.rule === rule.id && pathMatches(a.path, path) && (a.text === undefined || match![0].includes(a.text))
      )
      if (allowed) continue

      // The reported line is where the tested value starts: the capture
      // group when the rule names one, the whole match otherwise. A pattern
      // can begin by matching the line break before the line it is about, so
      // counting from the start of the match could report the previous line.
      const groupStart = rule.group !== undefined ? match.indices?.[rule.group]?.[0] : undefined
      const line = lineOf(groupStart ?? match.index)
      const key = `${rule.id}:${line}`
      if (seen.has(key)) continue
      seen.add(key)
      findings.push({ rule: rule.id, description: rule.description, line })
    }
  }
  return findings.sort((a, b) => a.line - b.line || a.rule.localeCompare(b.rule))
}
