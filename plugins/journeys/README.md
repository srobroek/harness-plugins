# journeys

Author, validate and maintain user journeys: documents that describe what a user
does and observes end to end, validated against the running product.

Ported from the omp-plugins `journeys` plugin.

## Install
Install the Pi package from npm:

```sh
pi install npm:@srobroek/pi-user-journeys
```

```sh
opencode plugin add 'github:srobroek/harness-plugins::path:plugins/journeys/opencode'
```

The plugin is also in this repository's Claude Code marketplaces
(`journeys@harness-plugins`). Both get the skills. Claude Code also gets the two
subagents as `journeys:journey-scribe` and `journeys:journey-validator`. Without the
tools, the skills run the copied `journeys.py` helper and copy the formulas by hand.

## Skills

Only `journeys-guide` is listed to the model in OpenCode: it is a router whose body maps each
situation to one of the skills below, which set `opencode/autoinvoke: false` and load by id. One listing
entry instead of one per skill keeps the per-request skills listing short.

The plugin registers these skills from `skills/`, unless a skill with the same id
already exists:

- `journey-init`: scaffold a `user-journeys` directory. Ships the templates
  (`FORMAT.md`, `README.template.md`, `journey.template.md`, `run.template.md`)
  and `scripts/journeys.py`, which it copies into the journeys directory.
- `journey-write`: author or amend journeys from feature evidence.
- `journey-verify`: validate journeys against the running product. Ships the two
  Beads formulas under `formulas/`.
- `journey-verify-changed`: validate only the journeys a diff affects.
- `journey-campaign`: fleet-scale validation with a fix loop.
- `journey-consolidate`: flush delta logs, prune runs and regenerate the index,
  with human approval.

## Journeys and E2E specs

Journeys stay the agent-validated source of truth. After a journey passes, its stable steps may
become a deterministic E2E spec tagged with the journey id; `journey-write` and `journey-verify`
describe the workflow. The tool for each surface is in the `e2e` row of `surfaces.md` in the
`toolchain-languages` skill.

## Agents

The plugin adds two subagents from `agents/`, converted from the omp agents with
`scripts/convert-agent.ts`:

- `journey-scribe` (steps 100): writes and amends journey documents; never drives the product.
  Its permissions are a tool allowlist: read, grep, glob, edit, shell, the `journey*`
  skills, Code Mode, the `lsp_*` tools and the journeys tools. Everything else, including web
  access and subagents, is denied and left out of its requests.
- `journey-validator`: drives one journey end to end and records a run. Web fetch,
  web search, skills and subagents are denied. It keeps a denylist rather than an
  allowlist because it drives the product through whatever MCP server the
  journey's profile names, and those tool names are not known in advance.

Both are hidden from the subagent catalog: the `journey-write`, `journey-verify` and
`journey-campaign` skills name them, so the parent spawns them by id.

Fields you configure for an agent with the same id win, and your permissions are
added after the shipped ones, so they take precedence. `journey-scribe` declares the
`standard` model tier and `journey-validator` the `reviewer` tier, in the
`x-opencode-model-role` request header. With the model-roles plugin, the tier picks
their model. Without it they inherit the caller's model. `journey-validator` runs at
most 400 steps.

On Pi, pi-subagents gives each agent only the tools its `tools` list names. Both agents
get `read`, `grep`, `find`, `ls`, `edit`, `write`, `bash`, `journeys_index` and
`journey_install_formulas`, and get the journeys tools from this package when it is
installed (a foreground child in standalone pi needs it in
`subagents.defaultSubagentOnlyExtensions`). Pi has no denylist form, so
`journey-validator` gets no MCP or browser tool. For a profile that drives the product
through one, set the validator's `tools` in `subagents.agentOverrides` to the list above
plus that tool (for example `mcp:<server>`); an override replaces the whole list. Without
it, the validator reports those steps as `blocked`.

The `tools` list and `subagents.agentOverrides` apply only
to standalone Pi with pi-subagents. Kiro Crew blocks Pi's subagent tool and runs no
agent file, so under Crew `journey-verify` and `journey-write` launch each agent with
`spawn_run`: the task tells the child to act as the agent defined in
`agents/<agent>.md` and states its limits, and the caller reads the reply. The child
is a normal Pi session with this package's extension loaded, so it has the journeys
tools and the session's own tools, including MCP and browser tools.

As on OpenCode, the Pi validator gets no skills. It follows `FORMAT.md` and its own
definition. `journey-verify` launches the validator, so the validator does not load it.

## Tools

- `journeys_index` runs the bundled `journeys.py` with `command` `index`, `lint` or
  `prune` on `journeysDir`, from the session directory. Lint checks structure, not
  semantic readiness. `prune` takes a nonnegative `keep` (default 20), deletes only
  with `yes=true`, and prunes one journey directory when `journey` is set (all of
  them otherwise). A run that times out (10 minutes) or is cancelled reports
  `complete: false` and its reason instead of an exit code.
- `journey_install_formulas` copies the bundled formulas into
  `<repoRoot>/.beads/formulas/`. Both required formulas are checked first; symlinked
  paths and divergent destinations are refused. `force=true` overwrites divergent
  formula files only.

Calls that write ask permission through `permission.assert` first: `journeys_index`
for `index` and `prune` with `yes=true`, and every `journey_install_formulas` call.
Lint and a dry-run prune do not. The action is the tool name; the resource is
`index <dir>`, `prune <dir> <journey>` (`*all*` for a directory-wide prune) or the
repository root. OpenCode's default policy allows unknown actions, so add a rule to
be prompted:

```jsonc
{
  "permissions": [
    { "action": "journeys_index", "resource": "prune *", "effect": "ask" },
    { "action": "journey_install_formulas", "resource": "*", "effect": "ask" }
  ]
}
```

Each validator records its journey's run and findings. The coordinator alone
updates the shared `INDEX.md` and `TRACKER.md` and commits journeys-directory
changes per wave. The filesystem safety checks are preflight checks and give no
lock against concurrent writers.
