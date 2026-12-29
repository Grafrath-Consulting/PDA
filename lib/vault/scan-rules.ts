import { parse as parseYaml } from 'yaml'
import type { ScanAllow, ScanCheck, ScanRule, ScanRules } from './scan'

// Reads a vault's own scan rules. The scan itself is in scan.ts.

export class VaultScanRulesError extends Error {}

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
