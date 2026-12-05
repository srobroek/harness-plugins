import type { Candidate, Lens } from "./types.ts"

/** Paging and totals for `challenge_scan`: pure functions over a finished candidate list. */

export const NO_FILE_TARGET = "(no file)"
/** As many candidates as the scan returned before paging, so a default call loses nothing; `pageSize` opts into smaller pages. */
export const DEFAULT_PAGE_SIZE = 500
export const MAX_PAGE_SIZE = 500

/** Which candidates a page draws from; every field narrows. `path` is a root-relative file or directory. */
export type Selection = { lens?: Lens; rule?: string; path?: string }
export type PageRequest = Selection & { page: number; pageSize: number }

export type ScanPage = {
  selection: Selection & { total: number; matched: number; page: number; pageSize: number; pages: number; returned: number; nextPage: number | null }
  /** Counts over the selected candidates, largest first. */
  totals: { byTarget: Record<string, number>; byLens: Record<string, number>; byRule: Record<string, number> }
  candidates: Candidate[]
}

/** A candidate's target directory: the first two directory segments of its file, "." for a file at the root. */
export function targetOf(file: string | null): string {
  if (file === null) return NO_FILE_TARGET
  const directory = file.split("/").slice(0, -1).slice(0, 2)
  return directory.length === 0 ? "." : directory.join("/")
}

function insidePath(file: string | null, path: string): boolean {
  const wanted = path.replace(/^(\.\/)+/, "").replace(/\/+$/, "")
  if (wanted === "" || wanted === ".") return true
  return file !== null && (file === wanted || file.startsWith(`${wanted}/`))
}

export function select(candidates: readonly Candidate[], by: Selection): Candidate[] {
  return candidates.filter(
    (c) => (by.lens === undefined || c.lens === by.lens) && (by.rule === undefined || c.rule === by.rule) && (by.path === undefined || insidePath(c.file, by.path)),
  )
}

function tally(keys: Iterable<string>): Record<string, number> {
  const counts = new Map<string, number>()
  for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1)
  return Object.fromEntries([...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])))
}

/**
 * Take one candidate from each target directory in turn (directories by name, each keeping its
 * input order), so any page holds a share of every directory and none crowds out the rest. A
 * directory leaves the rotation once it is used up, so a long list in one directory costs the
 * others nothing.
 */
export function interleave(candidates: readonly Candidate[]): Candidate[] {
  const groups = new Map<string, Candidate[]>()
  for (const candidate of candidates) {
    const target = targetOf(candidate.file)
    const group = groups.get(target)
    if (group) group.push(candidate)
    else groups.set(target, [candidate])
  }
  let active = [...groups.keys()].sort().map((key) => groups.get(key) ?? [])
  const ordered: Candidate[] = []
  for (let round = 0; active.length > 0; round++) {
    for (const list of active) ordered.push(list[round] as Candidate)
    active = active.filter((list) => list.length > round + 1)
  }
  return ordered
}

/** The selected candidates' totals and one page of them, interleaved across target directories. */
export function pageCandidates(all: readonly Candidate[], request: PageRequest): ScanPage {
  const { page, pageSize, ...by } = request
  const matched = select(all, by)
  const pages = Math.ceil(matched.length / pageSize)
  const candidates = interleave(matched).slice((page - 1) * pageSize, page * pageSize)
  return {
    selection: {
      ...by,
      total: all.length,
      matched: matched.length,
      page,
      pageSize,
      pages,
      returned: candidates.length,
      nextPage: page < pages ? page + 1 : null,
    },
    totals: {
      byTarget: tally(matched.map((c) => targetOf(c.file))),
      byLens: tally(matched.map((c) => c.lens)),
      byRule: tally(matched.map((c) => c.rule)),
    },
    candidates,
  }
}
