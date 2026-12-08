# whats-new

Research what changed between the version of a dependency, tool or service a
project uses and the latest one: breaking changes, deprecations, new features and
notable fixes. It reports and changes nothing.

## Install
Install the Pi package from npm:

```sh
pi install npm:@srobroek/pi-whats-new
```

```sh
opencode plugin add 'github:srobroek/harness-plugins::path:plugins/whats-new/opencode'
```

The plugin has OpenCode and pi extensions. It is not exported to Claude Code. The
Pi package declares `version_gap_scan` and the report-only `whats-new` agent.

## Agent

The `whats-new` agent is a subagent. Ask Pi to use it by name. The `whats-new` skill
also works in any session.

Besides `whats-new`, the agent may load the `lang-*` and `toolchain-*` skills, only to
find where an ecosystem records its installed version or toolchain pin. On Pi it lists
`whats-new`, the `lang-*` routers and `toolchain-guide`, and inherits no other skill.

Report-only policy denies dependency manifest and lockfile edits, installers and
upgrade commands, and `dep_apply`. OpenCode installs an evaluation hook for this
agent. It denies wrapped installers such as `sudo npm i`, commands inside
`bash -c` or substitutions, and manifest paths in any letter case.

The Pi extension registers a `tool_call` gate keyed on the skill. It turns on for the
rest of the session once the `whats-new` skill reaches the model by any load path: a
read of its `SKILL.md` body (`read`, or `cat`, `head`, `sed` and similar in bash; finding,
listing or grepping the file does not count, and neither does a read that errors or
returns nothing), Kiro Crew's `skill_search`
read of the `whats-new` key or a search that inlines its body, `/skill:whats-new`, or
Crew's `$whats-new` expansion, trigger or session-start delivery of the body. It also turns
on when `WHATS_NEW_READONLY=1` is set. The activation is saved in
the session file, so a reload or resume keeps the gate on and a new session starts
without it. On reload a saved tool load counts only if its saved result delivered the body. So the skill
runs report-only in place in any Pi session, a Kiro Crew-run one included, and a Crew
`spawn_run(backend="pi")` child that loads the skill is gated too. A pi-subagents
`whats-new` child still turns it on through its `<active_agent name="whats-new"/>`
prompt marker or, with a `parentSession` header, its session name. Sessions that never
load the skill keep their writes.

Pi foreground children do not load ambient parent extensions. The shipped `whats-new`
agent loads this package's extension and `pi-web-access` through
`subagentOnlyExtensions`, so the gate, `version_gap_scan`, `web_search`,
`fetch_content`, `get_search_content` and `source_check` work in its child
sessions. Install `pi-web-access` beside this package. A copy of the agent you
define yourself needs the same `subagentOnlyExtensions` entries.
The agent frontmatter (`subagentOnlyExtensions`, `skills`, `inheritSkills`) is read only
by pi-subagents in standalone pi. A Kiro Crew `spawn_run(backend="pi")` child runs no agent
file, so it gets the extension and tools from the installed packages instead.

The gate blocks `write` and `edit` calls for dependency manifests and lockfiles,
and installer or upgrade commands sent through `bash`. Other tools and research
commands are unaffected. Static inspection does not catch writes hidden in scripts,
`eval`, or other tools; it is not a sandbox.

## Tools

`version_gap_scan` lists root dependencies, offline and read-only. It prints one
tab-separated row per dependency: ecosystem, name, declared spec, resolved lockfile
version (`?` when unlocked), and `direct` or `transitive`.

The scanner reads root language manifests and reads `package-lock.json`, `uv.lock`
and `poetry.lock` for resolved versions. It does not read other Node lockfiles,
`Cargo.lock`, `go.sum`, `Pipfile.lock`, Ruby or PHP lockfiles, or workspace child
manifests. Resolve a declaration range separately when needed.

## Skill

The plugin registers the `whats-new` skill, unless one with that id already exists.
The skill links to recipes for registry, git and service-feed endpoints, and to a
report template.

## Works with

This package works with these pi packages. Install them next to it.

| Package | Required | For | Install |
| --- | --- | --- | --- |
| `pi-web-access` | yes | web search and fetch tools for the whats-new agent | `pi install npm:pi-web-access` |
