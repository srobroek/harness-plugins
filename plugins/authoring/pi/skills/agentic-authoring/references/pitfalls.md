# Pitfalls

## A hand edit to a generated file is lost or fails the check

**Symptom:** ``Generated files are stale. Run `harness-kit build` and commit the result:`` from `bun run check`, or an edit that vanishes after `bun run build`.
**Cause:** The file is build output: a harness copy of a skill, a translated agent, a manifest or a bundle. The build writes it from its source.
**Fix:** Edit the source in `common/`, `agents.src/`, `pi-src/`, `opencode/src/` or `lib/`. Run `bun run build`, and commit the source with the regenerated output.

## A tool name in backticks fails the lint of a shared skill

**Symptom:** `omp-syntax: omp tool name` from `authoring_lint` or `bun run steering` on a plain `SKILL.md` or reference.
**Cause:** The plain file ships to every harness. A backticked tool name or a harness URI that only one harness knows reads as a broken instruction on the others.
**Fix:** Name the tool in plain words ("the shell tool"). Put text for one harness in an `x.<harness>.md` variant next to the plain file.

## Auto-lint reports model-tier errors on an agent from another format

**Symptom:** `error agent-model-tier: no request.headers.x-opencode-model-role` after a write to an `agents/*.md` file that is not a harness-plugins agent source.
**Cause:** The lint applies the harness-plugins agent contract to every `agents/*.md` file, and a Claude Code agent, or a pi agent in the pi-subagents format for standalone pi, has no model-roles header or `steps`.
**Fix:** Leave such an agent as it is; the errors do not apply to its format. Set `"authoring": {"autoLint": false}` in `~/.pi/agent/settings.json` when they get in the way.

## A throwing tool_call handler takes the shell away

**Symptom:** `TypeError` from an extension on the first shell call, and every later shell call blocked with the same error.
**Cause:** On pi, a `tool_call` handler that throws blocks the tool call. A handler that runs on every shell call and throws on some input blocks the shell for the whole session.
**Fix:** Wrap the handler's fallible logic. An advisory handler returns nothing on an error; an integrity gate returns a refusal that says what it could not establish.

## Per-plugin updates restart the running service

**Symptom:** `ClientError ECONNRESET` during `opencode plugin update <package spec>`, then `Plugin is not configured` on the later updates in the loop.
**Cause:** On a headless host, a loop of per-plugin updates ran against the background service. Mid-loop, the service came back as a new `opencode serve --service` process and cut the update's connection and the live sessions. The trigger inside OpenCode is not confirmed.
**Fix:** Run one `opencode plugin update` with no target, not a loop. Add `--standalone` to run the update on a private server; whether that leaves the running service alone is untested. Restart the service at a time you choose, then update each plugin that still reports `Plugin is not configured`.
