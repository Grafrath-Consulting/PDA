import { parse as parseYaml } from 'yaml'
import { parseNote, titleFromPath } from './frontmatter'

// Validates a note against the schema its own vault defines in
// `_meta/schema.yaml`. PDA carries no vault rules of its own: every user's
// vault says what its notes must look like. Pure logic, no network.

type FieldKind = 'text' | 'date' | 'url' | 'link' | 'link_list' | 'list' | 'enum' | 'enum_list'

interface FieldSpec {
  kind: FieldKind
  enum?: string
}

interface TypeSpec {
  folder?: string
  path_contains?: string
  dated_title?: boolean
  required?: Record<string, FieldSpec>
  optional?: Record<string, FieldSpec>
  required_any?: string[][]
  required_when?: { when: Record<string, unknown>; fields: string[] }[]
}

export interface VaultSchema {
  version?: number
  enums: Record<string, string[]>
  common: { required: Record<string, FieldSpec>; optional: Record<string, FieldSpec> }
  types: Record<string, TypeSpec>
  filenames: { forbidden_characters: string; ascii_only: boolean }
  inbox: { folder: string | null }
}

export interface SchemaResult {
  /** Problems that block a write. */
  errors: string[]
  /** Things worth knowing that do not block a write. */
  warnings: string[]
}

export class VaultSchemaError extends Error {}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function asFieldSpecs(value: unknown): Record<string, FieldSpec> {
  const out: Record<string, FieldSpec> = {}
  for (const [name, raw] of Object.entries(asRecord(value))) {
    const spec = asRecord(raw)
    if (typeof spec.kind === 'string') {
      out[name] = { kind: spec.kind as FieldKind, enum: typeof spec.enum === 'string' ? spec.enum : undefined }
    }
  }
  return out
}

/** Parses the text of a vault's `_meta/schema.yaml`. Throws VaultSchemaError when it is unusable. */
export function parseSchema(yamlText: string): VaultSchema {
  let raw: unknown
  try {
    raw = parseYaml(yamlText)
  } catch (e) {
    throw new VaultSchemaError(`_meta/schema.yaml is not valid YAML: ${e instanceof Error ? e.message.split('\n')[0] : 'unknown error'}`)
  }
  const root = asRecord(raw)

  const enums: Record<string, string[]> = {}
  for (const [name, values] of Object.entries(asRecord(root.enums))) {
    if (Array.isArray(values)) enums[name] = values.map(v => String(v))
  }

  const common = asRecord(root.common)
  const types: Record<string, TypeSpec> = {}
  for (const [name, rawSpec] of Object.entries(asRecord(root.types))) {
    const spec = asRecord(rawSpec)
    types[name] = {
      folder: typeof spec.folder === 'string' ? spec.folder : undefined,
      path_contains: typeof spec.path_contains === 'string' ? spec.path_contains : undefined,
      dated_title: spec.dated_title === true,
      required: asFieldSpecs(spec.required),
      optional: asFieldSpecs(spec.optional),
      required_any: Array.isArray(spec.required_any)
        ? spec.required_any.filter(Array.isArray).map(group => (group as unknown[]).map(String))
        : [],
      required_when: Array.isArray(spec.required_when)
        ? spec.required_when.map(entry => {
            const e = asRecord(entry)
            return { when: asRecord(e.when), fields: Array.isArray(e.fields) ? e.fields.map(String) : [] }
          })
        : [],
    }
  }

  if (Object.keys(types).length === 0) {
    throw new VaultSchemaError('_meta/schema.yaml defines no note types.')
  }

  const filenames = asRecord(root.filenames)
  const inbox = asRecord(root.inbox)
  return {
    version: typeof root.version === 'number' ? root.version : undefined,
    enums,
    common: { required: asFieldSpecs(common.required), optional: asFieldSpecs(common.optional) },
    types,
    filenames: {
      forbidden_characters: typeof filenames.forbidden_characters === 'string' ? filenames.forbidden_characters : '',
      ascii_only: filenames.ascii_only === true,
    },
    inbox: { folder: typeof inbox.folder === 'string' ? inbox.folder : null },
  }
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const LINK_RE = /^\[\[[^[\]]+\]\]$/
const DATED_TITLE_RE = /^\d{4}-\d{2}-\d{2} \S/

function isRealDate(value: string): boolean {
  if (!DATE_RE.test(value)) return false
  const [y, m, d] = value.split('-').map(Number)
  const date = new Date(Date.UTC(y, m - 1, d))
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d
}

function isPresent(value: unknown): boolean {
  if (value === undefined || value === null) return false
  if (typeof value === 'string') return value.trim().length > 0
  if (Array.isArray(value)) return value.length > 0
  return true
}

// YAML reads an unquoted 2026-12-19 as a string under the core schema, but a
// Date can still arrive from other parsers; normalize both.
function scalarText(value: unknown): string | null {
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString().slice(0, 10)
  return null
}

function checkField(name: string, value: unknown, spec: FieldSpec, schema: VaultSchema): string | null {
  const allowed = spec.enum ? schema.enums[spec.enum] ?? [] : []
  switch (spec.kind) {
    case 'text': {
      const text = scalarText(value)
      return text ? null : `"${name}" must be text.`
    }
    case 'date': {
      const text = scalarText(value)
      return text && isRealDate(text) ? null : `"${name}" must be a date in the form YYYY-MM-DD.`
    }
    case 'url': {
      const text = scalarText(value)
      return text && /^https?:\/\/\S+$/i.test(text) ? null : `"${name}" must be an http or https URL.`
    }
    case 'link': {
      const text = scalarText(value)
      return text && LINK_RE.test(text) ? null : `"${name}" must be one quoted wikilink, such as "[[Jane Doe]]".`
    }
    case 'link_list': {
      const ok = Array.isArray(value) && value.length > 0 && value.every(v => typeof v === 'string' && LINK_RE.test(v.trim()))
      return ok ? null : `"${name}" must be a list of quoted wikilinks.`
    }
    case 'list': {
      const ok = Array.isArray(value) && value.every(v => scalarText(v) !== null)
      return ok ? null : `"${name}" must be a list.`
    }
    case 'enum': {
      const text = scalarText(value)
      return text && allowed.includes(text) ? null : `"${name}" must be one of: ${allowed.join(', ')}.`
    }
    case 'enum_list': {
      const items = Array.isArray(value) ? value : [value]
      const ok = items.length > 0 && items.every(v => {
        const text = scalarText(v)
        return text !== null && allowed.includes(text)
      })
      return ok ? null : `"${name}" must be one or more of: ${allowed.join(', ')}.`
    }
    default:
      return null
  }
}

/** Checks the file-name rules that apply to every file a tool writes. */
export function checkFileName(path: string, schema: VaultSchema | null): string[] {
  const errors: string[] = []
  const base = path.split('/').pop() ?? path
  const forbidden = schema?.filenames.forbidden_characters ?? '\\/:*?"<>|#^[]'
  const bad = Array.from(new Set(Array.from(base).filter(ch => forbidden.includes(ch))))
  if (bad.length > 0) {
    errors.push(`The file name contains characters that are not allowed: ${bad.join(' ')}`)
  }
  if ((schema?.filenames.ascii_only ?? true) && /[^\x20-\x7E]/.test(path)) {
    errors.push('The path must use plain ASCII characters only.')
  }
  return errors
}

function inFolder(path: string, folder: string): boolean {
  return path.split('/')[0] === folder
}

/**
 * Validates one note. `path` is relative to the vault root with forward
 * slashes; `content` is the full Markdown including frontmatter.
 */
export function validateNote(schema: VaultSchema, path: string, content: string): SchemaResult {
  const errors: string[] = [...checkFileName(path, schema)]
  const warnings: string[] = []

  // Inbox notes are quick captures. The schema checks them only for age.
  if (schema.inbox.folder && inFolder(path, schema.inbox.folder)) {
    return { errors, warnings }
  }

  const { frontmatter, frontmatterError } = parseNote(content)
  if (frontmatterError) {
    errors.push(frontmatterError)
    return { errors, warnings }
  }
  if (!frontmatter) {
    errors.push('The note has no frontmatter. Every note outside the Inbox starts with a properties block between two --- lines.')
    return { errors, warnings }
  }

  const known = new Set<string>()
  const checkGroup = (specs: Record<string, FieldSpec>, required: boolean) => {
    for (const [name, spec] of Object.entries(specs)) {
      known.add(name)
      const value = frontmatter[name]
      if (!isPresent(value)) {
        if (required) errors.push(`The required property "${name}" is missing.`)
        continue
      }
      const problem = checkField(name, value, spec, schema)
      if (problem) errors.push(problem)
    }
  }

  checkGroup(schema.common.required, true)
  checkGroup(schema.common.optional, false)

  const typeName = scalarText(frontmatter.type)
  const typeSpec = typeName ? schema.types[typeName] : undefined
  if (typeName && !typeSpec) {
    // The enum check above has already reported an unknown type when the
    // schema lists types; this covers a schema whose enum and types differ.
    if (!errors.some(e => e.startsWith('"type"'))) errors.push(`The schema has no rules for the type "${typeName}".`)
  }

  if (typeSpec) {
    checkGroup(typeSpec.required ?? {}, true)
    checkGroup(typeSpec.optional ?? {}, false)

    for (const group of typeSpec.required_any ?? []) {
      if (!group.some(name => isPresent(frontmatter[name]))) {
        errors.push(`At least one of these properties is required: ${group.join(', ')}.`)
      }
    }

    for (const rule of typeSpec.required_when ?? []) {
      const applies = Object.entries(rule.when).every(([name, expected]) => scalarText(frontmatter[name]) === String(expected))
      if (!applies) continue
      const condition = Object.entries(rule.when).map(([k, v]) => `${k} is ${String(v)}`).join(' and ')
      for (const name of rule.fields) {
        if (!isPresent(frontmatter[name])) errors.push(`The property "${name}" is required when ${condition}.`)
      }
    }

    if (typeSpec.dated_title && !DATED_TITLE_RE.test(titleFromPath(path))) {
      errors.push(`A ${typeName} note's file name must begin with its date, as in "2026-12-19 Short description.md".`)
    }
    if (typeSpec.folder && !inFolder(path, typeSpec.folder)) {
      errors.push(`A ${typeName} note must live in the "${typeSpec.folder}" folder.`)
    }
    if (typeSpec.path_contains && !path.split('/').slice(0, -1).includes(typeSpec.path_contains)) {
      errors.push(`A ${typeName} note must live in a "${typeSpec.path_contains}" folder.`)
    }
  }

  const unknown = Object.keys(frontmatter).filter(name => !known.has(name))
  if (unknown.length > 0) {
    warnings.push(`These properties are not in the schema for this note type: ${unknown.join(', ')}.`)
  }

  return { errors, warnings }
}
