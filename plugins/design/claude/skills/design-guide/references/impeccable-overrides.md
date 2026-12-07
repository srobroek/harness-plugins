# Overrides of the vendored impeccable skill

The design plugin ships `impeccable` as upstream wrote it. Where this page and an `impeccable`
file disagree, this page wins. It is the project's brief for that skill, and in the skill's own
rules the brief wins. Read it right after you load `impeccable`, and apply only the
entries for the route you run.

## harden

Harden what the interface shows and does. That covers inputs, text lengths, empty and error
states, loading, the network failures the UI must survive, and the locales the product ships.

- Server-side validation, rate limiting, offline mode and old-browser support are not part
  of a UI task. The interface may depend on one the product lacks. Then report the gap as a
  finding with its evidence, and build the missing part only when the task asks for it.
- Test the languages, browsers and network conditions the product supports. Skip the rest of
  the reference's testing list.
- Apply the reference's **Avoid** list to the code you change. Leave the rest of the product
  as it is.

## layout and typeset

Match the depth to the target.

- One component or element, such as one card's spacing or one heading's weight: run one
  combined pass. Answer the questions that bear on the change with evidence, run the
  detector scan on the changed files, fix, and scan once more.
- A page, a flow or a shared token or scale: run the two isolated assessments and the full
  verify list as the reference describes.

## doctor and updates

This copy ships with the design plugin, so the plugin manager updates it. When `impeccable
context` reports `UPDATE_AVAILABLE`, say that the design plugin's next release brings it.
Never run `npx impeccable update`, `impeccable update` or `impeccable install` for it.

## hooks

On pi and OpenCode the design plugin installs no detector hook. Do not run
`/impeccable hooks on`, `off` or `reset` there. When the user asks for a scan, run the
`design_impeccable_scan` tool on the changed files or the served URL instead. The
`status` action and the `ignore-rule`, `ignore-file` and `ignore-value` actions still work.
They read and edit `.impeccable/config.json`, and the tool reads that file too. On Claude Code, the skill's hooks
page applies as written.

## Sign-in

Do not open a message with the `npx impeccable login` prompt that `init` asks for. Mention
the Impeccable account only when the user asks about keeping critiques or audits there.

## Critique by a subagent

A subagent that critiques for a parent, such as `design-critic`, follows its own critique
skills and its brief. It does not run the impeccable `critique` route: that route spawns its
own isolated assessments, and the parent already runs independent critics side by side.

## Asking the user

Where an `impeccable` file names a question tool (the `question` tool, `AskUserQuestion`, or
the structured question tool), ask the user with the question tool this harness gives you; if
none, ask in plain text. Then wait for the answer, as the file says.
