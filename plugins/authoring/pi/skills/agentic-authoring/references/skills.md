# Skills

A skill is a directory with a `SKILL.md` that the harness lists by name and description and loads
when a task matches. Claude Code and pi both read the Agent Skills format.

## Layout

```
skills/<name>/
  SKILL.md           frontmatter and the core guidance
  references/        detail the body links to, one level deep
  scripts/           the deterministic work, executable
```

- The name uses lowercase letters, digits and hyphens, at most 64 characters, and matches the directory.
- The frontmatter holds `name` and `description`.
- With `disable-model-invocation: true`, the model does not load the skill on its own. The user
  still runs it as a slash command.
- Links are relative to the file (`references/topic.md`, `scripts/check.py`). An absolute host path
  breaks on every other machine.

## The description

The description is the trigger. It sits in every request, so keep it short. Say what the skill
does and when to use it, at the narrowest trigger that is still right. The format allows 1024
characters, and harness-plugins caps it at 160 (`bun run descriptions`).

```yaml
description: Create and validate Postgres schema migrations. Use when adding or changing a migration, or reviewing its rollout.
```

## The body

- Keep `SKILL.md` to the guidance the model needs on every load, roughly a screen or two. Move
  detail to a reference and say when to read it ("for a gate that runs a subprocess, read
  references/gates.md"), so the model reads it only then.
- Give the goal, the constraints and the decision boundaries, and leave the steps to the model.
  A numbered workflow earns its place only when the order matters and the model cannot infer it.
- Put parsing, counting, validating and rendering in a script. The body says when to run it, what
  it prints and what to do with the result. The logic stays in the script.
- Name tools in plain words ("the shell tool", "the tool that starts a child agent"). When one
  harness needs different text, ship a variant next to the plain file. One exception: Kiro Crew
  blocks pi's `subagent` tool, so under Crew a skill that launches children names Crew's `spawn_run` (one child, or
  `tasks[]` for a wave), `workflow_run` (phases that may rerun) or `session_create` (a
  long-lived worker, when present), or stays neutral.
- Pin versions exactly (`uvx pkg@1.2.3`, `npx -y pkg@1.2.3`), so Renovate's managers find and update them.

## Variants in harness-plugins

The build copies `common/skills/` into every harness tree. An `x.<harness>.md` variant replaces
the plain `x.md` in one tree: `SKILL.pi.md` for pi, `SKILL.claude.md` for Claude Code, and the
same suffixes for references. The plain file carries no
harness-specific syntax, which the `omp-syntax` lint enforces. A language skill fills every concern
of the toolchain spec (`bun run concerns`).

## Pitfalls

A skill keeps the failures it has hit in `references/pitfalls.md`, and `SKILL.md` links to it.
Each entry has a `## <title>` heading and three lines in this order:

```markdown
## Per-plugin updates restart the running service

**Symptom:** `ClientError ECONNRESET` during `opencode plugin update <spec>`.
**Cause:** The update loop restarted the background service mid-loop.
**Fix:** Run one `opencode plugin update` with no target.
```

The Symptom quotes the exact error text in a code span, so a search for the error finds the entry.
The `bun run pitfalls` check and `authoring_lint` check the format and the link.

## Template

```markdown
---
name: <kebab-name>
description: <what it does. Use when <the narrowest right trigger>.>
---

# <Title>

<One or two sentences: what the skill is for and where its scope ends.>

## <Guidance section>

<The goal, the constraints, the decision boundaries. One clause of reason where it is not obvious.>

Run `scripts/<x>` to <deterministic job>; it prints <shape>. <What to do with the result.>

For <named condition>, read `references/<topic>.md` (as a Markdown link in the real skill).
```
