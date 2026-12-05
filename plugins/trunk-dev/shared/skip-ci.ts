/**
 * The skip-CI reminder. The forges read different text for different events, so each command is checked against
 * the fields and markers its forge documents:
 * - a commit message (`git commit`): GitHub Actions skips for [skip ci], [ci skip], [no ci], [skip actions] or
 *   [actions skip]; GitLab for [ci skip] or [skip ci];
 * - `gh pr merge --subject/--body`: the text becomes the merge commit's message, so the GitHub markers apply;
 * - `glab mr ... --title`: GitLab reads the MR title for [ci skip] or [skip ci].
 * A PR title or body, or an MR description, is not read. This never blocks; the plugin appends the reminder to the
 * completed call's result.
 */

import { DEFAULT_GIT_WRAPPERS, isGitCommand } from "@srobroek/opencode-lib/git-wrappers"
import { invocations } from "./shell.js"

const GITHUB_MARKER = /\[(?:skip\s+ci|ci\s+skip|no\s+ci|skip\s+actions|actions\s+skip)\]/i
const GITLAB_MARKER = /\[(?:skip\s+ci|ci\s+skip)\]/i

const TAIL = " even when the marker is quoted as prose; remove it when CI must run."

export const SKIP_CI_ADVISORY =
  "trunk-dev: this commit message contains a skip-CI marker. GitHub Actions skips workflow runs for [skip ci], [ci skip], [no ci], [skip actions] or [actions skip], and GitLab skips the pipeline for [ci skip] or [skip ci]," +
  TAIL
export const SKIP_CI_GITHUB_MERGE_ADVISORY =
  "trunk-dev: this merge commit text contains a skip-CI marker. GitHub Actions skips workflow runs for [skip ci], [ci skip], [no ci], [skip actions] or [actions skip] in a commit message," +
  TAIL
export const SKIP_CI_GITLAB_MR_ADVISORY =
  "trunk-dev: this MR title contains a skip-CI marker. GitLab skips the pipeline for [ci skip] or [skip ci]," + TAIL

type Source = { words: readonly string[]; marker: RegExp; advisory: string; hereDocuments: boolean }

/** The values of the options named `names` (`-t value`, `--title value` or `--title=value`). */
function optionValues(words: readonly string[], names: readonly string[]): string[] {
  const values: string[] = []
  for (let i = 0; i < words.length; i++) {
    const word = words[i] as string
    if (names.includes(word)) {
      if (i + 1 < words.length) values.push(words[++i] as string)
      continue
    }
    const equals = names.find((name) => name.startsWith("--") && word.startsWith(`${name}=`))
    if (equals !== undefined) values.push(word.slice(equals.length + 1))
  }
  return values
}

/** The text of a commit, merge or MR operation that its forge reads for a skip marker, with that forge's marker. */
function forgeText(argv: readonly string[], gitWrappers: readonly string[]): Source | undefined {
  const [head, second] = argv
  if (head === "glab" && second === "mr") {
    return { words: optionValues(argv.slice(2), ["-t", "--title"]), marker: GITLAB_MARKER, advisory: SKIP_CI_GITLAB_MR_ADVISORY, hereDocuments: false }
  }
  if (head === "gh" && second === "pr" && argv[2] === "merge") {
    const rest = argv.slice(3)
    return {
      words: optionValues(rest, ["-t", "--subject", "-b", "--body"]),
      marker: GITHUB_MARKER,
      advisory: SKIP_CI_GITHUB_MERGE_ADVISORY,
      hereDocuments: optionValues(rest, ["-F", "--body-file"]).includes("-"),
    }
  }
  if (!isGitCommand(head, gitWrappers)) return undefined
  for (let i = 1; i < argv.length; i++) {
    const word = argv[i] as string
    if (word === "-C" || word === "-c") {
      i++
      continue
    }
    if (word.startsWith("-")) continue
    return word === "commit" ? { words: argv.slice(i + 1), marker: GITHUB_MARKER, advisory: SKIP_CI_ADVISORY, hereDocuments: true } : undefined
  }
  return undefined
}

/**
 * The reminder when a commit, merge or MR command's own words (or a commit's here-document) carry a skip-CI marker
 * its forge reads; `gitWrappers` name the commands read as git.
 */
export function skipCiAdvisory(
  command: string,
  cwd = "/",
  gitWrappers: readonly string[] = DEFAULT_GIT_WRAPPERS,
): string | undefined {
  try {
    for (const invocation of invocations(command, cwd)) {
      const source = forgeText(invocation.argv, gitWrappers)
      if (source === undefined) continue
      if (source.words.some((word) => source.marker.test(word))) return source.advisory
      if (source.hereDocuments && invocation.hereDocuments.some((document) => source.marker.test(document.body))) return source.advisory
    }
    return undefined
  } catch {
    return undefined
  }
}
