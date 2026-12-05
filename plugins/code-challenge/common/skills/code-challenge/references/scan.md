# SCAN

Phase SCAN uses analyzers the repository can already run, with an isolated lens profile that does not edit repo config and respects its suppressions. No custom rules and no sandbox. A hit from a rule the repository does not enable is tagged "rule not enabled in repo".

Run analyzers through `challenge_scan`. It plans per language, lens and depth, runs each recipe and returns normalised candidates plus a coverage list. Write the candidates you walked to `scan.json`.

Input (all optional):
- `root`: target root; default the session directory.
- `files`: files, directories or globs inside the root to scope the scan.
- `languages`: `ts`, `python`, `go`, `rust`; by default detected from the root markers and from the extensions of the repository's files, so Python under a TypeScript root is found and more recipes can run than when only root markers counted. A default call returns as many candidates as before, up to 500 per page. When the git file listing fails or the sample outside git stops short (the file or directory-entry cap, the depth bound, or an unreadable directory), `coverage` holds a `gap` entry with recipe `*` saying so, and you pass `languages` explicitly. Outside git, detection reads at most 5,000 files, 20,000 directory entries and 6 directory levels.
- `lenses`: lenses to keep; all by default.
- `depth`: `quick`, `standard` (default) or `deep`.
- `timeoutSeconds`: per analyzer, default 120, at most 900.
- `runId`: raw tool output goes to `<git-dir>/code-challenge/<runId>/scan/`.
- `lens`, `rule`, `path` (a root-relative file or directory): narrow which candidates the result pages.
- `page` (from 1) and `pageSize` (default 500, at most 500): walk the selection; a smaller `pageSize` gives smaller pages. Every call runs the analyzers again.
- `allowCode`: also run recipes that execute repository or downloaded code. Off by default.

Output (JSON text), summary first: `root`, `languages`, `depth`, `selection` (`total`, `matched`, `page`, `pageSize`, `pages`, `returned`, `nextPage`), `totals` (`byTarget`, `byLens`, `byRule`: counts over the selected candidates, largest first; a target is the first two directory segments of the file), `candidates` (one page), `candidateCount` and `truncated` (kept for older callers: the scan's total, and whether the page holds fewer than every matched candidate), `coverage`, `timings` and `rawDir`. A page takes candidates round-robin across the target directories that still have some, so one directory cannot crowd out the rest.

Read `languages` and `totals` before the candidates. Every hit must reach `scan.json`. When `selection.pages` is above 1, walk `nextPage` to the end with the inputs unchanged, or make disjoint selections (for example one per `lens`, or one per top-level `path`) that together cover the whole scan, and walk each to its end. If you leave hits out, record the selection and its count in the run's gaps. Each call re-runs the analyzers and the repository may change between calls, so keep the page count low; pass `runId` on every call to keep the raw output. A `coverage` gap with recipe `*` means language detection was partial: rerun with explicit `languages` before trusting `languages`. A candidate is `{lens, tool, rule, file, line, message, ruleEnabledInRepo}`. `file` and `line` are `null` when the tool gave none (for example an import-linter module with no file); the target is then `(no file)`. `ruleEnabledInRepo` is `true` or `false` where the scan could tell (ruff, golangci-lint) and `null` otherwise. A coverage entry is `{recipe, tool, language, status, reason?}` with status `ran`, `skipped` or `gap`.

Code-running recipes: clippy, golangci-lint, deadcode, knip, import-linter and every one-off `bunx`, `uvx` or `go run` execute repository or downloaded code. Without `allowCode` the scan skips them and lists each as a gap, "not run without allowCode: <what it runs and writes>; pass allowCode: true to run it". The tool never asks. Pass `allowCode: true` only for a repository the user trusts: one they said they wrote or trust, or after asking them. In autonomous mode, without that word from the user, scan without it and report the gaps.

| Language | Analyzers | Needs a build |
|---|---|---|
| TypeScript | `biome`, `oxlint` (perf rules), `@e18e/depend`, `knip` | knip with project references |
| Python | `ruff` (SIM, PERF, FURB, UP, C4, PIE, RET, TRY, BLE, ASYNC, LOG, G, T20, ERA, F401, F841), `vulture` | no |
| Go | `golangci-lint` (staticcheck, unused, prealloc, perfsprint, gocritic, modernize, usestdlibvars, bodyclose, sloglint), `deadcode` | yes |
| Rust | `cargo clippy` (perf, complexity, suspicious, `manual_*`), `cargo-machete` | yes |
| All | `lizard` (cyclomatic complexity and function length) | no |

Rules:
- `quick` depth runs no analyzer that needs a build.
- A missing analyzer is a gap in the report, never an install. Install commands live in `lang-*-quality`.
- `challenge_scan` runs the analyzer on `PATH`, else a one-off runner at the pin in `scan/pins.ts`. When the repository pins another version of that analyzer (its lockfile or toolchain file), say so in `gaps`: rules and defaults can differ, so treat a hit or a miss as a lead. A tool that fails to start (a version shim that wants another version, a checkout with no `node_modules` or virtualenv) is a gap with the tool's error. Never run `bun install`, `npm ci`, `uv sync` or the like to fill it; ask the user to install, or report the gap.
- Zero hits from a run whose tools did not start is a gap, never a clean result.
- Output a tool did not produce in its format is a gap, never "no findings".
- A hit is a lead for CHALLENGE; it becomes a finding only with its own evidence.
- Record per hit: tool, rule, `path:line` (null when unknown), message, `rule_enabled_in_repo` (from `ruleEnabledInRepo`).
