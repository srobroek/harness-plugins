# Plugins and extensions

A plugin packages skills, agents, commands, rules, hooks and code for a harness. An extension is
the code part on pi: a TypeScript module the harness loads into its process.

## The package per harness

- Claude Code: a plugin directory with `.claude-plugin/plugin.json`, and `skills/`, `agents/`,
  `commands/`, `hooks/hooks.json` and `.mcp.json` as it needs them. A marketplace lists plugins in
  `.claude-plugin/marketplace.json`.
- pi: an npm package with the `pi-package` keyword whose `package.json` `pi` key lists its
  `extensions`, `skills` and `prompts`. An extension default-exports a factory that takes the
  extension API and registers tools, commands and event handlers.

## harness-plugins

The repository builds every harness tree from one source per plugin:

- `plugins/<name>/package.json` holds the `agent-plugins` key: `harnesses`, `scope`, `entries` for
  OpenCode bundles, `claudeEntries`, and `piEntries` that map bundle names to `pi-src/` sources.
- Sources are `common/` (skills, agents, formulas, rules), `agents.src/`, `opencode/src/`,
  `pi-src/`, `claude-hooks.json` and `lib/`.
- The manifests, marketplaces, inventories, harness trees, `opencode/dist/` and
  `pi/extensions/*.js` are output. Change the source and run `bun run build`, because the next
  build overwrites a hand edit.
- A pi package is published to npm as `@srobroek/pi-<name>` when its plugin is released.

## Code

- Keep each decision in a pure exported function over plain inputs, and test that function. The
  extension factory, or an OpenCode `setup`, stays a thin adapter that reads the host context,
  calls the functions and returns the cleanup.
- Code two plugins need goes into `lib/` and is imported as `@srobroek/opencode-lib/<module>`; the
  build inlines it into each bundle. No plugin imports another, and a test that spans plugins goes into `tests/`.
- A bundle's runtime dependencies go in the root `package.json`, because the build inlines them.
- Read a plugin's pi options from its own key in the user settings file with `loadPiPluginSettings`
  from `@srobroek/opencode-lib/pi-settings`. Project settings are repository content, and a
  repository cannot loosen a gate.
- Keep changing state out of the system prompt; it breaks the provider's prompt cache. A context
  hook adds stable text only.

## Extension safety

- On pi, a `tool_call` handler that throws blocks the tool. A handler on every shell call that
  throws on a bad input takes the shell away for the whole session. Wrap fallible logic.
- An advisory handler allows the call on uncertainty, and an integrity gate blocks it. See [gates](gates.md).
- Use `tool_result` for advisory work such as a lint report. It runs after the tool, so a failure
  there loses only the report.
- Filter on cheap facts (tool name, path prefix) before any file read or subprocess, and cache an
  expensive result.
- Run subprocesses with an argument array and an explicit timeout, never a shell string.
- Look tokens up in a `Set` or a `Map`. A plain object answers for `constructor` and the other
  prototype keys.
- Keep session state in the factory's closure, never at module scope. Child sessions load the
  same module and bind the factory again.
- Register tools and handlers in the factory, and start background work at `session_start`. A
  timer callback that throws escapes as an uncaught exception, so give it a `try`/`catch` and stop
  the timer at `session_shutdown`.

## Tests

- Test the pure functions directly and the adapter against a fake extension API.
- A test that does real process or git work sets a measured timeout or uses a cheaper fixture.
  An example is `setDefaultTimeout(30_000)` with a comment that states the measured time.
- A test writes an executable through `writeExecutable` from `@srobroek/opencode-lib/executable-fixture`.
- A test signals only the PIDs it started, never `pkill -f` or `killall`.
- Run one test file at a time, `bun test --timeout 600000 <file>`, while working on it.

## Ownership and reaching a session

- chezmoi owns machine-wide harness configuration under `~/.pi/agent/` and `~/.claude/`:
  settings, MCP servers, the global steering, and user extensions, skills and prompt templates.
  Edit their chezmoi source with the `chezmoi-editor` skill, when installed, not the deployed files.
- harness-plugins owns the installable packages. A change reaches pi after `pi update --extensions`,
  and a running session after `/reload`. `pi list` shows the installed packages, and `pi mcp list`
  shows the MCP servers.
- A project keeps its own configuration under `.pi/` and `.claude/`. For pi, settings go in
  `.pi/settings.json`, MCP servers in `.pi/mcp.json`, skills in `.pi/skills/` and prompt templates in
  `.pi/prompts/`. After the user trusts the
  project, pi loads its packages and resources. Review its executable extensions and its configuration before you grant trust.

## Commits and releases

- Commits follow Conventional Commits, with the plugin name as the scope: `feat(<plugin>): ...`.
- A `feat` or `fix` commit under `plugins/<name>/` releases that plugin, tagged `<name>--v<version>`.
  The user decides on a breaking change and its `BREAKING CHANGE` footer.
- Run `bun run check` before every commit; `just verify` runs every gate CI runs.
- Pin versions exactly in skills, docs and `.mcp.json`, in the shapes Renovate's managers match.
  `@srobroek/harness-kit` and its workflow tags share one version; bump them together.
