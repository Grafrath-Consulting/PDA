import { parse as parseYaml } from 'yaml'

// A vault note is a Markdown file that may open with YAML frontmatter between
// two `---` lines. These helpers are pure so they can be exercised without the
// network.

export interface ParsedNote {
  /** The parsed frontmatter mapping, or null when the note has none. */
  frontmatter: Record<string, unknown> | null
  /** Set when a frontmatter block exists but is not a valid YAML mapping. */
  frontmatterError: string | null
  /** The Markdown after the frontmatter block. */
  body: string
}

const FRONTMATTER_RE = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/

export function parseNote(content: string): ParsedNote {
  // Tolerate a UTF-8 byte order mark, which some Windows editors add.
  const text = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content
  const match = FRONTMATTER_RE.exec(text)
  if (!match) return { frontmatter: null, frontmatterError: null, body: text }

  const body = text.slice(match[0].length)
  try {
    const parsed: unknown = parseYaml(match[1])
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { frontmatter: null, frontmatterError: 'The frontmatter is not a list of properties.', body }
    }
    return { frontmatter: parsed as Record<string, unknown>, frontmatterError: null, body }
  } catch (e) {
    const reason = e instanceof Error ? e.message.split('\n')[0] : 'unknown error'
    return { frontmatter: null, frontmatterError: `The frontmatter is not valid YAML: ${reason}`, body }
  }
}

/** The note's title: its file name without the folder and the .md extension. */
export function titleFromPath(path: string): string {
  const base = path.split('/').pop() ?? path
  return base.replace(/\.md$/i, '')
}

export function isNotePath(path: string): boolean {
  return /\.md$/i.test(path)
}

/** The aliases a note declares, as trimmed non-empty strings. */
export function aliasesOf(frontmatter: Record<string, unknown> | null): string[] {
  const raw = frontmatter?.aliases
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : []
  return list
    .filter((a): a is string | number => typeof a === 'string' || typeof a === 'number')
    .map(a => String(a).trim())
    .filter(a => a.length > 0)
}
