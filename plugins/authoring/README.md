# authoring

The `agentic-authoring` skill, the `authoring_lint` tool and auto-lint. They help write and audit
agentic tooling: skills, agents, `AGENTS.md` and rules, plugins and extensions, tools, gates,
commands and Beads formulas.

## Install

Install the pi package from npm:

```sh
pi install npm:@srobroek/pi-authoring
```

The plugin is also in this repository's Claude Code marketplaces (`authoring@harness-plugins`).
Claude Code gets the skill only; the tool and auto-lint are pi extension code.

## Skill

`agentic-authoring` holds the shared standard (where the source lives, the writing style,
precedence and the lint) and one reference per kind under `references/`:

- `skills.md`, `agents.md`, `steering.md`, `plugins.md`, `tools.md`, `gates.md`, `commands.md`
  and `formulas.md`: how to write each kind.
- `surface-choice.md`: which surface a piece of guidance belongs on.
- `audit.md`: how to audit existing steering.
- `style.md`: the writing style with examples, and the vendor guidance it rests on.
- `pitfalls.md`: known failures and their fixes.

## Tool

`authoring_lint` takes `paths`, which are files or directories. It lints each skill, pitfalls file,
skill reference, agent, rule and `AGENTS.md` or `CLAUDE.md` file it finds. The rules come from
`lintAgenticFile` in `lib/src/authoring-lint.ts`. It skips `.git` and `node_modules`, and it refuses
a path that has either as a component. It lints no FIFO or other special file. It lints no symbolic link
and no path below one under the session directory or repository root, even when a path names one.
Auto-lint of a file the agent writes follows symbolic links. The result is one summary line and
one line per finding. Errors, a missing path and an unreadable file fail the call; warnings
(emphasis, hedges, model names) are listed without failing it.

Some checks hold only for a repository whose root holds a `harness-kit.json`: the agent model-roles
tier, model pin and `steps`, and the Oh My Pi syntax check. They run on the authored sources there:
`plugins/<name>/common/`, `plugins/<name>/agents.src/` and `shared/agents/`. Every other file gets
the generic checks: frontmatter, description length, relative links and the prose warnings.
Auto-lint uses the same split.

## Auto-lint

After a successful `write` or `edit` of a file the lint recognizes, the extension lints that file
and appends its errors to the tool result. A file without errors adds nothing, and warnings are
left to `authoring_lint`.

Auto-lint is on by default. Turn it off in `~/.pi/agent/settings.json`:

```json
{ "authoring": { "autoLint": false } }
```

The extension reads the user settings file at each lint, so the change applies without a reload.
A project's `.pi/settings.json` is not read.
