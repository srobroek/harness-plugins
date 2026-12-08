# SpecKit workflow (srobroek.speckit-beads)

This repository uses SpecKit (`.specify/`, `specs/`). Not every section applies to every request.

- For a read-only asset inspection, apply only `DEFAULT` and `SPEC IDENTITY`.
- For a lifecycle command, apply only the sections named by `COMMAND ROUTING`.
- Do not execute setup, molecule, task, gate, review, decision, or sub-process instructions unless the active command names that section.


The upstream SpecKit commands (`speckit-*` skills, `/speckit.*` commands or prompts) are unmodified; they still talk about tasks.md.
This layer redirects them: state lives in beads, never tasks.md. The poured
molecule is the phase DAG and the only statement of step order.

BEADS (lifecycle commands)
MUST Run `bd prime` once per session for Beads' own workflow and command reference;
  this block adds only the SpecKit layer. Load the `speckit-ledger` skill for the
  spec-specific ledger rules.

EXECUTION (lifecycle commands only)
MUST Invoke SpecKit commands through their runtime-native interface.
NOT Invoke deprecated `/speckit.implement`; the plugin replaces the implement command with this route.
MUST Work the task beads directly under the unconditional `implement` step.
MUST Begin implementation child work only after the implement step's
  prerequisites are satisfied, including every unwaived analysis approval gate.
NOT Proceed with open questions, unresolved gaps, or unapproved intent changes.

SETUP (`speckit_setup` only)
MUST Copy every `formulas/*.formula.toml` from this plugin into `.beads/formulas/`
  (the `speckit-setup` skill / `speckit_setup` tool does this). Keep `mol-`
  prefixed filenames; `bd mol bond` resolves only prefixed stems.
DEFAULT Until setup creates the beads workspace, preserve upstream SpecKit artifact behavior.

SPEC MODE (setup and spec-producing commands)
DEFAULT Follow the project's existing documentation convention. Use an acceptance note
  for understood local work; use a lightweight spec or the full Specify/SpecKit
  workflow when uncertainty, affected contracts, or recovery difficulty require it.
NOT Create `specs/` or `.specify/` solely for a small script or mechanical change.
MUST Keep SpecKit specs in `specs/` and preserve required project records.
MUST Choose one spec mode per project: no SpecKit, lightweight specs, or the full
  Specify/SpecKit workflow. Document a mode change; do not introduce a competing workflow.
MUST Keep `.specify/` workflow assets separate from durable project docs in `docs/`.

SPEC IDENTITY (spec-producing commands)
MUST Set `--spec-id <NNN-slug>` on every bead a spec produces, including
  `bd update` after `bd mol pour`.

MOLECULE PER FEATURE (spec-producing commands)
MUST Pour one molecule per spec dir. Profiles: `speckit-basic`,
  `speckit-lean`, `speckit-feature`. All take `autonomous`.
  Pass an explicit `--var autonomous=<yes|no>` when pouring,
  then `bd update <root-id> --spec-id <NNN-slug>
  --set-metadata spec_dir=specs/<NNN-slug>`.
DEFAULT Track position with `bd mol current <root-id>`.

SPEC EPIC (spec-producing commands)
MUST Nest the molecule root under the spec's feature epic: the open epic with the
  spec's `spec_id`.
DEFAULT `speckit_start` bonds the root there and titles it `<NNN-slug> (<profile>)`.
MUST File the spec's tasks under the molecule's implement step, never directly
  under the epic.

EPIC EDGES (spec-producing commands)
NEVER Link an epic to a step of its own molecule with `blocks`. The parent link
  already carries that relation, and the edge turns the nesting into a cycle.
MUST Order specced epics (epics with a live molecule) with `related` edges and a
  note on both epics. A `blocks` edge on such an epic marks every step of its
  molecule blocked, specify included.

TASK ORDER (spec-producing commands)
MUST Put the real cross-spec order on task edges. The consuming task blocks on the
  producing task or its contract bead.
DEFAULT Use epic-to-epic `blocks` only onto an epic that has no live molecule.

SPEC START TOOL (new or resumed spec lifecycle)
MUST Use the `speckit_start` tool for workflow start and resume.
MUST On `CHOICE_REQUIRED`, `MIGRATION_REQUIRED` or `REPARENT_REQUIRED`, ask the
  returned question. Then call the tool again with only the user's explicit answer
  and decision.
MUST Send a migration answer as `migrate`, with the pending `approvals=no` and root.
MUST Send a reparent answer as `reparent`, with the root.
MUST Pass `epic` when more than one open epic carries the spec's `spec_id`.
MUST Relay every warning a READY result carries to the user.

SPEC START (new or resumed spec lifecycle)
MUST Before pouring, bonding, or advancing, find the spec's existing molecule root;
  read its metadata if one exists.
MUST Reuse a recorded `human_approvals` choice of exactly `yes` or `no`.
MUST If no choice is recorded, ask: "Require routine human approval checkpoints
  for this spec/run? Yes or no." Wait for an explicit answer before creating gates.
MUST Map `human_approvals=yes` to `autonomous=no`, and `human_approvals=no`
  to `autonomous=yes`. Neither unattended mode nor human unavailability is an answer.
MUST Persist the choice with `bd update <root-id> --set-metadata human_approvals=<yes|no>
  --set-metadata autonomous=<no|yes> --append-notes "<explicit user decision>"`,
  retaining `spec_dir`; read back with `bd show <root-id> --json` before advancing.
MUST Stop on invalid or contradictory recorded values; obtain an explicit correction
  without changing the existing gate graph silently.
MUST Report the spec/run, both selections, the enabled routine checkpoints,
  and that reviews, tests, and consequential safety/provider confirmations remain required.
MUST On an existing gated run, obtain explicit migration authorization before
  changing its recorded choice. Record the decision and preserve gate history.
NOT Silently resolve or force-close existing human gates during migration.
MUST At `/speckit.specify`, query parked work (`bd list --status deferred --json`)
  and surface hits before writing the spec.
DEFAULT Skip the `mkdir -p` that `/speckit.specify` asks for; writing the file with
  the write tool creates its directory.
MUST Pour before writing the spec, after obtaining the explicit choice;
  persist the choice on the new root before advancing to specification work.
  Profiles live in this plugin's `formulas/`; `bd cook <name>`.
MUST Validate `autonomous` as exactly `yes` or `no` before pouring.

TASK STATE (task-producing commands)
MUST When /speckit.tasks instructs writing specs/*/tasks.md, load the
  `speckit-ledger` skill and create the implement step's task graph per its contract:
  one `bd create --graph specs/<NNN-slug>/tasks.graph.json`, dry-run first, each node
  with `parent_id` <implement-step-id>, `spec_id` <NNN-slug>, acceptance criteria and
  routing metadata, and `blocks` edges for true dependencies only. Then read the
  identities back: `bd list --parent <implement-step-id> --json`.
MUST When a later phase instructs reading tasks.md, query beads:
  `bd query 'spec_id="<NNN-slug>"' --json`.
MUST Keep the implement parent open until every implementation child is closed.

GATES (molecule lifecycle commands)
MUST Resolve a human gate with `bd gate resolve <gate-id>` then `bd close <step-id>`.
MUST Omit routine clarify, analyze, and verification sign-off gates only when
  the recorded choice is `human_approvals=no`; retain them when it is `yes`.
MUST Record review findings and the questions a reviewer would have been asked
  on each preceding step when routine sign-off is omitted.
MUST Run clarification, analysis, independent spec/security/code reviews,
  verification, and tests regardless of the routine approval choice.
NOT Waive consequential safety/provider confirmations or unresolved requirements.
MUST Wait only on gates that are actual dependencies of the selected work.
NOT Treat future-stage or unrelated gates as a repository-wide blockade;
  independent settled implementation, pre-spec, and governance work may continue.
NOT `bd close <gate-id>` to resolve a gate.

COMMAND ROUTING (lifecycle commands)
- constitution: project-scoped; do not pour a molecule.
- tinyspec: no lifecycle; do not pour. If it grows, stop and pour a feature molecule.
- bugfix.report: active spec -> `bd mol bond mol-speckit-bugfix`; no spec -> create
  the spec dir first. The patch step's tasks.md write is denied -- create beads.
- brownfield.bootstrap: read legacy tasks.md; import once as beads; never write it.
- cleanup / cleanup.run / converge / iterate.apply / reconcile.run / refine.propagate:
  their tasks.md writes are denied. Create children of the implement step instead.
- analyze: run inline (not a subagent); task state from `bd list --spec`.
- taskstoissues / github.taskstoissues: blocked; task state already lives in beads.
  Link an existing GitHub issue with `bd update <id> --external-ref gh-<number>`.
- a step with `execution_agent_type` metadata: spawn that agent (`speckit-verify`,
  `speckit-sync`) as a subagent, name the step's bead id in the prompt, and
  pass `execution_agent_mode` as `mode: <value>` or `execution_agent_scope` as
  `scope: <value>`. Never route such a step to any other agent. Set the model on
  each launch; a `mode: review` verify runs on a model family other than the
  implementer's. Under Kiro Crew use `spawn_run` (independent steps as one
  `tasks[]` wave, each entry with its own `model`); Crew loads no agent file, so
  each task starts with the body of the agent's `agents/<id>.md` below its
  frontmatter. Wait for the completion event, then save the reply as `<id>.md`
  yourself. On OpenCode the task tool;
  on standalone pi the `subagent` tool.
- review steps (speckit-verify `mode: review`) / qa.run: bond `mol-speckit-fix-findings` for code defects; converge
  for NEVER-built requirements.
- retro.run: read beads (`bd list --spec --status all --json`), close reasons,
  wisps, and decision beads -- not only spec.md/plan.md.

PR REVIEW LOOP (PR lifecycle commands)
MUST Follow the delivery plugin's `delivery-git-workflow` rule for automated PR
  review through landing or human escalation; unrelated spec work continues.

DECISIONS (phase transitions)
MUST Register a hard-to-reverse choice when it lands (`adr` skill / decision bead).
Phases that earn a record: plan, critique/security, analyze, implement, iterate.

SUB-PROCESS MOLECULES (sub-process commands)
MUST Bond, do not pour loose: `bd mol bond mol-speckit-<name> <target-id> --var feature=<NNN-slug>`.
Bond to the target the formula header names: the step that found the work for
bugfix and fix-findings, the feature root for iterate and refine.
