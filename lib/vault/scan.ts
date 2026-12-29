// Scans note content for things that must never be committed to a vault:
// credentials and consumer data. The rules come from the vault's own
// `_meta/scan-rules.yaml`; DEFAULT_SCAN_RULES below is the fallback for a
// vault that has no such file; scan-rules.ts reads the vault's file. Pure
// logic, no network. The editor uses this in the browser too, through
// lib/blocks/secret-scan.ts, so keep the YAML parser out of it.
//
// A finding never carries the matched text. Reports name the rule and the
// line, so a secret is not echoed back through a tool result or a log.

export type ScanCheck = 'luhn' | 'ssn' | 'secret_value'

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
 * Finds every match of one rule. The value is the matched secret, for a caller
 * that has to compare it. It must never reach a message, a log, or a result.
 */
export function findMatches(rule: ScanRule, content: string): { match: string; value: string; line: number }[] {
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

  const found: { match: string; value: string; line: number }[] = []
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
    // The reported line is where the tested value starts: the capture
    // group when the rule names one, the whole match otherwise. A pattern
    // can begin by matching the line break before the line it is about, so
    // counting from the start of the match could report the previous line.
    const groupStart = rule.group !== undefined ? match.indices?.[rule.group]?.[0] : undefined
    found.push({ match: match[0], value, line: lineOf(groupStart ?? match.index) })
  }
  return found
}

/**
 * Scans one file's content. Returns one finding per rule per line, in line
 * order. The line is the one where the tested value starts. The matched text
 * is deliberately not part of a finding.
 */
export function scanContent(rules: ScanRules, path: string, content: string): ScanFinding[] {
  if (isScanSkipped(rules, path)) return []

  const findings: ScanFinding[] = []
  const seen = new Set<string>()
  for (const rule of rules.rules) {
    for (const { match, line } of findMatches(rule, content)) {
      const allowed = rules.allow.some(a =>
        a.rule === rule.id && pathMatches(a.path, path) && (a.text === undefined || match.includes(a.text))
      )
      if (allowed) continue
      const key = `${rule.id}:${line}`
      if (seen.has(key)) continue
      seen.add(key)
      findings.push({ rule: rule.id, description: rule.description, line })
    }
  }
  return findings.sort((a, b) => a.line - b.line || a.rule.localeCompare(b.rule))
}
