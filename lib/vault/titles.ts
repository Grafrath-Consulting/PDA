import { isNotePath, titleFromPath } from './frontmatter'

// Every note title in a vault is unique, without regard to case, so that a
// wikilink never needs a folder path. Pure logic, no network.

export interface TitleCollision {
  /** The name that collides: the new note's title or one of its aliases. */
  name: string
  /** The path of the existing note that already holds that title. */
  existingPath: string
}

/** Maps each lowercased note title to its path. `paths` is every file in the vault. */
export function buildTitleIndex(paths: string[]): Map<string, string> {
  const index = new Map<string, string>()
  for (const path of paths) {
    if (!isNotePath(path)) continue
    const key = titleFromPath(path).toLowerCase()
    // Keep the first holder; a vault that already has duplicates is the
    // housekeeper's to report.
    if (!index.has(key)) index.set(key, path)
  }
  return index
}

/**
 * Finds existing notes whose title equals the new note's title or one of its
 * aliases. The note at `path` itself is ignored, so an update to an existing
 * note does not collide with itself.
 */
export function findTitleCollisions(paths: string[], path: string, aliases: string[]): TitleCollision[] {
  const index = buildTitleIndex(paths.filter(p => p !== path))
  const collisions: TitleCollision[] = []
  const seen = new Set<string>()
  for (const name of [titleFromPath(path), ...aliases]) {
    const key = name.trim().toLowerCase()
    if (!key || seen.has(key)) continue
    seen.add(key)
    const existingPath = index.get(key)
    if (existingPath) collisions.push({ name, existingPath })
  }
  return collisions
}

/** Aliases that repeat the note's own title or each other, which adds nothing and confuses lookups. */
export function findRedundantAliases(path: string, aliases: string[]): string[] {
  const title = titleFromPath(path).toLowerCase()
  const seen = new Set<string>()
  const redundant: string[] = []
  for (const alias of aliases) {
    const key = alias.trim().toLowerCase()
    if (key === title || seen.has(key)) redundant.push(alias)
    seen.add(key)
  }
  return redundant
}
