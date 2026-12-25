import { titleFromPath } from './frontmatter'

// Word search over note text. Pure: no network. It ranks notes with BM25, so
// a rare word counts for more than a common one, and a long note does not win
// just by being long.

export interface NoteText {
  path: string
  text: string
}

export interface PreparedNote extends NoteText {
  lowerPath: string
  lowerTitle: string
  lowerText: string
}

export interface TextSearchHit {
  path: string
  title: string
  matched: 'title' | 'content'
  fragments?: string[]
}

const K1 = 1.2
const B = 0.5
const TITLE_WEIGHT = 4
// A note must cover this share of the query, by weight of its words. It keeps
// out notes that share only one ordinary word with a long question.
const MIN_COVERAGE = 0.35
// Notes that use the query's words side by side rank higher. Only the best
// candidates are checked, because it means reading each one again.
const PAIR_CANDIDATES = 1000
const MAX_PAIRS = 20
const MAX_FRAGMENTS = 3
const FRAGMENT_CHARS = 240

const STOP_WORDS = new Set((
  'a about an and any are as at be been but by can could did do does for from had has have how i if in into is it its ' +
  'me my of on or our should so that the their them then there these they this to was we were what when where which ' +
  'who whom whose why will with would you your'
).split(' '))

export function prepareNote(note: NoteText): PreparedNote {
  return {
    ...note,
    lowerPath: note.path.toLowerCase(),
    lowerTitle: titleFromPath(note.path).toLowerCase(),
    lowerText: note.text.toLowerCase(),
  }
}

// Built from strings because the TypeScript target predates the `u` flag.
const WORD_CHAR = new RegExp('[\\p{L}\\p{N}]', 'u')
const LETTERS_ONLY_RE = new RegExp('^\\p{L}+$', 'u')
const WORD_RE = new RegExp("[\\p{L}\\p{N}]+(?:[_.:/@'^-]+[\\p{L}\\p{N}]+)*", 'gu')

/** True when the text holds at least one letter or digit to look for. */
export function hasWords(text: string): boolean {
  return WORD_CHAR.test(text)
}

interface Term {
  /** The text looked for: a stem, a literal, or a quoted phrase. */
  text: string
  /** Letters that may follow the text inside the same word; null means any. */
  maxTail: number | null
  /** False when a match may start in the middle of a word. */
  atWordStart: boolean
  required: boolean
}

// Trims common English endings so that "invoices" finds "invoice" and
// "paused" finds "pausing". Short words are left alone.
function stem(word: string): string {
  if (word.length < 5 || !/^[a-z]+$/.test(word)) return word
  for (const ending of ['ing', 'ies', 'ed', 'es', 's', 'e', 'y']) {
    if (ending === 's' && word.endsWith('ss')) continue
    if (word.endsWith(ending) && word.length - ending.length >= 4) return word.slice(0, -ending.length)
  }
  return word
}

export function parseQuery(query: string): Term[] {
  const terms: Term[] = []
  const seen = new Set<string>()
  const add = (term: Term) => {
    const key = `${term.required}|${term.text}`
    if (term.text.length === 0 || seen.has(key)) return
    seen.add(key)
    terms.push(term)
  }
  const rest = query.toLowerCase().replace(/"([^"]*)"/g, (_, phrase: string) => {
    add({ text: phrase.trim(), maxTail: null, atWordStart: false, required: true })
    return ' '
  })
  // A word may hold inner punctuation, so names like list_blocks stay whole.
  const words = rest.match(WORD_RE) ?? []
  const meaningful = words.filter(w => !STOP_WORDS.has(w))
  for (const raw of meaningful.length > 0 ? meaningful : words) {
    const word = raw.replace(/'s$/, '')
    const text = stem(word)
    const plain = LETTERS_ONLY_RE.test(word)
    add({ text, maxTail: !plain || word.length < 3 ? 0 : 3, atWordStart: true, required: false })
  }
  return terms
}

function isWordChar(text: string, at: number): boolean {
  if (at < 0 || at >= text.length) return false
  const code = text.charCodeAt(at)
  if (code < 128) return (code >= 97 && code <= 122) || (code >= 48 && code <= 57) || (code >= 65 && code <= 90)
  return WORD_CHAR.test(text[at])
}

/** Where a term occurs in lowercased text, up to `max` places. */
function occurrences(text: string, term: Term, max: number): number[] {
  const found: number[] = []
  for (let at = text.indexOf(term.text); at !== -1 && found.length < max; at = text.indexOf(term.text, at + term.text.length)) {
    if (term.atWordStart && isWordChar(text, at - 1)) continue
    if (term.maxTail !== null) {
      let tail = at + term.text.length
      while (tail - at - term.text.length <= term.maxTail && isWordChar(text, tail)) tail++
      if (tail - at - term.text.length > term.maxTail) continue
    }
    found.push(at)
  }
  return found
}

/** One pattern for each two neighboring words of the query, stop words included. */
function pairPatterns(query: string): RegExp[] {
  const words = query.toLowerCase().match(WORD_RE) ?? []
  const pairs = new Set<string>()
  for (let i = 0; i + 1 < words.length && pairs.size < MAX_PAIRS; i++) {
    const [a, b] = [words[i], words[i + 1]].map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    // Up to five characters of spacing or punctuation, such as "**" or a line break.
    pairs.add(`${a}[^\\p{L}\\p{N}]{1,5}${b}(?![\\p{L}\\p{N}])`)
  }
  return Array.from(pairs).map(source => new RegExp(`(?<![\\p{L}\\p{N}])${source}`, 'u'))
}

function fragmentsOf(note: PreparedNote, terms: Term[]): string[] {
  // Lowercasing can change the length of a few non-English letters. The
  // positions would then be off, so cut from the lowercased text instead.
  const source = note.text.length === note.lowerText.length ? note.text : note.lowerText
  const marks = terms.flatMap((term, index) => occurrences(note.lowerText, term, 50).map(at => ({ at, index })))
  marks.sort((a, b) => a.at - b.at)

  const windows = marks.map((mark, i) => {
    const seen = new Set<number>()
    for (let j = i; j < marks.length && marks[j].at < mark.at + FRAGMENT_CHARS * 0.75; j++) seen.add(marks[j].index)
    return { at: mark.at, distinct: seen.size }
  }).sort((a, b) => b.distinct - a.distinct || a.at - b.at)

  const chosen: number[] = []
  for (const window of windows) {
    if (chosen.length === MAX_FRAGMENTS) break
    if (chosen.every(at => Math.abs(at - window.at) >= FRAGMENT_CHARS)) chosen.push(window.at)
  }
  return chosen.sort((a, b) => a - b).map(at => {
    const start = Math.max(0, at - FRAGMENT_CHARS / 4)
    const end = Math.min(source.length, start + FRAGMENT_CHARS)
    const text = source.slice(start, end).replace(/\s+/g, ' ').trim()
    return `${start > 0 ? '...' : ''}${text}${end < source.length ? '...' : ''}`
  })
}

/** Notes whose path holds every word and quoted phrase of the query, shortest title first. */
export function searchPaths(paths: string[], query: string): string[] {
  const phrases: string[] = []
  const rest = query.toLowerCase().replace(/"([^"]*)"/g, (_, phrase: string) => {
    phrases.push(phrase.trim())
    return ' '
  })
  const words = [...phrases, ...rest.replace(/"/g, ' ').split(/\s+/)].filter(w => w.length > 0)
  if (words.length === 0) return []
  return paths
    .filter(path => {
      const lower = path.toLowerCase()
      return words.every(word => lower.includes(word))
    })
    .sort((a, b) => titleFromPath(a).length - titleFromPath(b).length || a.localeCompare(b))
}

export function searchText(notes: PreparedNote[], query: string, limit: number): TextSearchHit[] {
  const terms = parseQuery(query)
  const byPath = new Set(searchPaths(notes.map(n => n.path), query))
  const totalLength = notes.reduce((sum, n) => sum + n.lowerText.length, 0)
  const averageLength = totalLength / Math.max(notes.length, 1) || 1

  const stats = terms.map(given => {
    const count = (term: Term) => notes.map(n => ({
      inTitle: occurrences(n.lowerTitle, term, 1).length > 0,
      inText: occurrences(n.lowerText, term, 100).length,
    }))
    const holders = (list: { inTitle: boolean; inText: number }[]) => list.filter(c => c.inTitle || c.inText > 0).length
    let term = given
    let counts = count(term)
    // Nothing starts with this word, so accept it anywhere, such as "pay" in "SwervePay".
    if (holders(counts) === 0 && !given.required && given.text.length >= 3) {
      term = { ...given, atWordStart: false, maxTail: null }
      counts = count(term)
    }
    const df = holders(counts)
    return { term, counts, idf: Math.log(1 + (notes.length - df + 0.5) / (df + 0.5)) }
  })
  const totalIdf = stats.reduce((sum, s) => sum + s.idf, 0)

  const scored: { note: PreparedNote; score: number; title: boolean }[] = []
  notes.forEach((note, i) => {
    const title = byPath.has(note.path)
    let score = 0
    let covered = 0
    let missingRequired = false
    for (const { term, counts, idf } of stats) {
      const { inTitle, inText } = counts[i]
      if (!inTitle && inText === 0) {
        if (term.required) missingRequired = true
        continue
      }
      covered += idf
      const length = 1 - B + B * (note.lowerText.length / averageLength)
      score += idf * ((inText * (K1 + 1)) / (inText + K1 * length) + (inTitle ? TITLE_WEIGHT : 0))
    }
    const coverage = totalIdf > 0 ? covered / totalIdf : 0
    if (!title && (missingRequired || coverage < MIN_COVERAGE || covered === 0)) return
    scored.push({ note, score: score * coverage * coverage, title })
  })

  const candidates = [...scored].sort((a, b) => b.score - a.score).slice(0, PAIR_CANDIDATES)
  for (const pattern of pairPatterns(query)) {
    const holders = candidates.filter(c => pattern.test(c.note.lowerText))
    const idf = Math.log(1 + (notes.length - holders.length + 0.5) / (holders.length + 0.5))
    for (const holder of holders) holder.score += idf
  }

  scored.sort((a, b) =>
    Number(b.title) - Number(a.title) ||
    (a.title ? a.note.lowerTitle.length - b.note.lowerTitle.length : 0) ||
    b.score - a.score ||
    a.note.path.localeCompare(b.note.path))

  return scored.slice(0, limit).map(({ note, title }) => {
    const fragments = fragmentsOf(note, stats.map(s => s.term))
    return {
      path: note.path,
      title: titleFromPath(note.path),
      matched: title ? 'title' as const : 'content' as const,
      ...(fragments.length > 0 ? { fragments } : {}),
    }
  })
}
