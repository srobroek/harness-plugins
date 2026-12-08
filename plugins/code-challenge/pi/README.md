# code-challenge

Challenge existing code for simplification, performance, stability, hand-rolled code and structure. Every finding carries a locator and an evidence tier (`proven`, `measured` or `hypothesis`). The plugin plans; it never edits source.

The plugin ships to OpenCode and OMP (`harnesses: ["opencode", "omp"]`). It has no Claude Code tree: the skill needs the `challenge_*` tools and subagents.
## Install

```sh
pi install npm:@srobroek/pi-code-challenge
```

## Use

`/code-challenge [auto] [quick|standard|deep] [target]` loads the `code-challenge` skill. `auto` runs it autonomously: INTAKE is the only phase that asks questions, and then only what the arguments and the repository cannot answer.

| Depth | Phases |
| --- | --- |
| `quick` | INTAKE, SCAN, CHALLENGE, DELIVER (chat report only; no build-needing analyzers, no REFUTE) |
| `standard` (default) | INTAKE, SCAN, CHALLENGE, RESEARCH, REFUTE, DECIDE, DELIVER |
| `deep` | standard, with every finding refuted, the reverse dependency direction researched and benchmarks run |

A run stores its files in `<git-dir>/code-challenge/<run-id>/`: `intake.json`, `scan.json`, `findings.json`, `research.json`, `verdicts.json`, `decisions.jsonl`, `report.json` and `report.md`. The two JSON Schemas for `report.json` and `decisions.jsonl` ship in the skill's `references/`.

## Lenses

Thirteen lenses, one reference each: scope (the code against its design and docs: missing requirements, drift, unrequested features and features built beyond the design), simplification, over-engineering, optimisation, performance, efficiency, stability, hand-rolled code (standard library or framework), hand-rolled code (third-party library), dead code, observability, structure and tests. Each reference lists what to look for, the evidence it needs and the steering skills to load (`quality-profiling`, `lang-*-profiling`, `lang-*-libraries`, `lang-*-quality`, `toolchain-quality-observability`, `quality-code-policy`, `quality-test-audit`).

## Delegation

On Pi, `code-challenger` spawns nothing: it has no `subagent` tool. It keeps its own turns for judgement and reads small and local targets inline. For bulk, judgement-free reading (many files, a whole package, an outside question about a licence, CVE state or alternative) it asks its parent for readers. Under standalone pi it calls `contact_supervisor` (provided by pi-subagents) with `reason: "need_decision"`. Under Kiro Crew, where `contact_supervisor` is absent, it sends the same request as `work_report` with `status: "question"` when bound to a work item, as `ask_question` in a dashboard session with no item, and as its final reply when it runs as a `spawn_run` child (the caller answers with `spawn_continue`). The message starts `DELEGATE scout: <task>` or `DELEGATE researcher: <question>`, names the cheap model tier and asks for compact output. It batches its readers into one request, one `DELEGATE` line per reader task, and waits for the one reply, which holds every result or artifact path. It confirms every claim a finding rests on with its own tool result.

The lead owns the fan-out. For a large target it splits the work into disjoint file groups or lenses and launches one challenger per group. It answers a `DELEGATE` request by launching that reader (`scout`, or `researcher` from `@srobroek/pi-agent-researcher` when installed) on a cheap model tier, then answers the request with one `subagent_supervisor reply` holding every result or output path. Readers are read-only, so the lead may place them on any machine.

OpenCode and OMP keep the earlier behaviour: the challenger spawns the helper itself, because they have no supervisor channel.

| Harness | Bulk reading | Outside questions (licence, CVE, alternatives) |
| --- | --- | --- |
| OpenCode | `explore`, on `tier: "cheap"` | `researcher` |
| OMP | `scout` | `researcher` |
| Pi | `scout`, launched by the lead on a cheap model tier | `researcher`, launched by the lead |

## Pi subagent tools

`code-challenger` adds `challenge_scan`, `challenge_lib_facts`, `symbol_search`, `module_report`, `project_report`, `read_symbol`, `read_enclosing`, `ast_grep_search`, `ast_grep_outline`, `lens_diagnostics`, `pi_lens_activate_tools`, `web_search`, `fetch_content`, `get_search_content`, `source_check`, `quality_test_summarize`, `quality_test_compare`, `repomix_pack`, `dep_scan`, `version_gap_scan`, and `mcp:context7` to its existing tools.

`refactor-challenger` adds `bash`, `challenge_scan`, `challenge_lib_facts`, `symbol_search`, `module_report`, `project_report`, `read_symbol`, `read_enclosing`, `ast_grep_search`, `ast_grep_outline`, `lens_diagnostics`, `pi_lens_activate_tools`, `web_search`, `fetch_content`, `get_search_content`, `source_check`, `quality_test_summarize`, `quality_test_compare`, `repomix_pack`, `dep_scan`, `version_gap_scan`, and `mcp:context7` to its existing tools. It uses `bash` for read-only diagnostics such as linters and type checks.

Both challengers load this package's own extension in their child sessions for the `challenge_*` tools. Both see the Pi skills catalog; `code-challenger` also gets the `code-challenge` skill, whose lens references it reads first, and can use `quality-test-audit` from `@srobroek/pi-code-quality`.

Neither challenger has `write` or `edit`. To get a challenge report as a file, have the caller save the agent's final reply. Under standalone pi, pass the `output` option of the `subagent` call: pi-subagents saves the reply to that path. Give an absolute path for a file in the project; pi-subagents puts a relative `output` path under the run's artifact directory. Under Kiro Crew, the caller of `spawn_run` writes the returned reply to the file.

Pi-lens keeps `ast_grep_search` and `ast_grep_outline` inactive until `pi_lens_activate_tools` runs; activation takes effect on the next turn. `lsp_navigation` and `ast_grep_replace` are not granted.

Required Pi packages: `pi-lens`, `pi-web-access`, `@srobroek/pi-code-quality`, `@srobroek/pi-repomix`, `@srobroek/pi-dep-update`, and `@srobroek/pi-whats-new`. Configure the `context7` Pi MCP server in `~/.pi/agent/mcp.json` for `mcp:context7`.

## Agents

| Agent | Tier | Role |
| --- | --- | --- |
| `code-challenger` (steps 60) | reviewer | Read-only and advisory. Always autonomous: skips INTAKE and takes its target and lens from the brief. Never a blocking verdict. One per lens at CHALLENGE. |
| `refactor-challenger` (steps 60) | reviewer | Read-only critic at REFUTE. Accepts the sniff brief and the code-challenge brief. Attacks library swaps (maintenance, edge-case coverage, migration cost), performance claims without a measurement, simplifications that drop behaviour, and changes to code no test protects. |
## Developing this plugin

Maintainers build the composed agents with `bun run build` from `agents.src/` and
the shared review core. The Pi source is `pi-src/index.ts`; the maintainer build
bundles it to `pi/extensions/index.js` and copies it to `omp/extensions/index.js`.
OMP loads Pi extensions unchanged. Both agents are composed from `agents.src/` and
the shared review core; `refactor-challenger` also ships in `sniff` until the
change dropping its copy is released. Do not release this plugin before that
sniff release. Bun is used for maintainer builds, not required at plugin runtime.

## Tools

| Name | Kind | Purpose |
| --- | --- | --- |
| `/code-challenge` | command | Load the skill with the mode, depth and target |
| `challenge_setup` | tool | Copy the formulas into a beads workspace's `.beads/formulas/` |
| `challenge_lib_facts` | tool | Registry, OSV and GitHub facts for 1 to 6 packages (npm, pypi, crates, go); facts only |
| `challenge_validate` | tool | Check a run's `report.json` and `decisions.jsonl` against the shipped JSON Schemas |
| `challenge_scan` | tool | Run the SCAN analyzers; return totals, then a page of normalised candidates. Recipes that run repository or downloaded code run only with `allowCode: true` |

## OMP

The OMP tree has the same skill, agents and formulas. Its extension registers the four tools and `/code-challenge`. The tools take the same parameters as the OpenCode ones and return the same text, with the OpenCode metadata as `details`.

In OMP both agents keep `bash` and `eval`, because their prompts run linters, type checks and read-only benchmarks. OMP cannot limit either tool to read-only commands, so each agent file opens with a notice and the agent keeps to the limits itself.

Skill text: the `*.omp.md` files name OMP's `ask` and `read` tools instead of OpenCode's `question` tool and `webfetch`. The CHALLENGE brief names each lens reference by its `skill://code-challenge/references/` URI.

## Code-running analyzers

Some recipes execute repository or downloaded code: clippy, golangci-lint, deadcode, knip, import-linter and the one-off `bunx`, `uvx` and `go run` runs.

- By default `challenge_scan` skips them. Each one is a coverage gap that names what it would run and says to pass `allowCode: true`.
- With `allowCode: true`, every planned recipe runs.
- The tool shows no dialog, so it behaves the same with and without an interactive UI, in OpenCode and in OMP.
- The skill passes `allowCode` only for a repository the user trusts, or after asking them.
- In OMP the tool declares the `exec` approval tier, so OMP's approval mode governs each call, and a `tools.approval.challenge_scan: deny` entry blocks it.

## Paging a scan

`challenge_scan` returns the summary first, then one page of candidates:

- `languages` and `depth`, then `selection` (`total`, `matched`, `page`, `pageSize`, `pages`, `returned`, `nextPage`).
- `totals`: counts per target directory (the first two directory segments of the file), per lens and per rule, over the selected candidates, largest first.
- `candidates`: one page of up to 500 candidates (the default and the most a call returns); a smaller `pageSize` gives smaller pages. A page takes one candidate at a time, round-robin across the target directories that still have candidates, so no directory crowds out the rest. A directory keeps its file and line order.
- `candidateCount` and `truncated`, kept for callers written against the earlier shape: `candidateCount` is `selection.total`, and `truncated` is true when the page holds fewer candidates than `selection.matched`.
- `coverage`, `timings` and `rawDir`.

`lens`, `rule` and `path` (a root-relative file or directory) narrow the selection, and `page` and `pageSize` walk it. Every call runs the analyzers again; nothing is saved between calls. A scan with more than 500 matched candidates needs `nextPage` followed to the end with the inputs unchanged, or disjoint selections that together cover it; expect a page to differ if the repository changed between calls. With a `runId`, the raw tool output goes to `<git-dir>/code-challenge/<run-id>/scan/`, as before.

Languages come from the root markers (`package.json`, `pyproject.toml`, `go.mod`, `Cargo.toml` and the like) and from the extensions of the repository's files, so Python under a TypeScript root is found, and more recipes can run than when only root markers counted. A default call returns as many candidates as before, up to 500 per page. In a git repository the files are the ones git lists and does not ignore; when that listing fails, detection falls back to the root markers and `coverage` holds a `gap` entry with recipe `*`. Outside git, detection reads a sample: a breadth-first walk that reads at most 5,000 files and 20,000 directory entries and descends at most 6 directory levels, skipping `node_modules`, `dist`, `target`, virtualenvs and symlinks. When the sample stops short, `coverage` holds a `gap` entry with recipe `*`; pass `languages` explicitly then.

`allowCode` replaced `staticOnly` in 2.0.0. The default now runs static recipes only, and no call asks for consent.

## Beads formulas

`challenge_setup` installs nine formulas. Pour the full run with `bd mol pour code-challenge --var target=<paths> --var run_id=<run-id>`. Each phase also runs alone as `mol-challenge-<phase>` (`intake`, `scan`, `challenge`, `research`, `refute`, `decide`, `deliver`) with `--var target= --var run_id= --var depth= --var mode=`. The lead agent sequences the phases and writes every file, bead and log line. Only two steps route to a subagent, both read-only: `mol-challenge-lens` (`analyse-lens`, to `code-challenger`, bonded once per lens by `mol-challenge-challenge`) and `mol-challenge-refute` (`attack-findings`, to `refactor-challenger`). The formulas declare what those steps need in `requires_actions`, and a test checks that the agent's permissions allow it.

## Works with

This package works with these pi packages. Install them next to it.

| Package | Required | For | Install |
| --- | --- | --- | --- |
| `pi-lens` | yes | code-intelligence and AST search tools for the challengers | `pi install npm:pi-lens` |
| `pi-web-access` | yes | web research tools for the code challenger | `pi install npm:pi-web-access` |
| `@srobroek/pi-code-quality` | yes | test review tools for the code challenger and refactor challenger | `pi install npm:@srobroek/pi-code-quality` |
| `@srobroek/pi-repomix` | yes | repository packing for the challengers | `pi install npm:@srobroek/pi-repomix` |
| `@srobroek/pi-dep-update` | yes | read-only dependency scan tools for the challengers | `pi install npm:@srobroek/pi-dep-update` |
| `@srobroek/pi-whats-new` | yes | version gap scan tools for the challengers | `pi install npm:@srobroek/pi-whats-new` |
