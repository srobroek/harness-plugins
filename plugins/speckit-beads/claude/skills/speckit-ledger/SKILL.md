---
name: speckit-ledger
description: Use when a SpecKit command writes, reads or changes a feature's tasks; they live as beads under the implement step, never in tasks.md.
---

# SpecKit ledger

A SpecKit feature keeps its tasks as beads under the `implement` step of its molecule.
`specs/<NNN-slug>/tasks.md` holds no state. Nothing creates, edits or copies it, and the
speckit-beads plugin refuses the write. Once per session, run `bd prime` for the general
`bd` reference. This skill adds only the SpecKit conventions.

## Find the implement step

1. `bd query 'spec_id="<NNN-slug>"' --json` lists the spec's beads. The run root is the
   molecule titled `<NNN-slug> (<profile>)`, or for an older run, the epic or molecule
   titled `speckit-basic`, `speckit-lean` or `speckit-feature`. The spec's feature epic
   is its parent.
2. `bd mol current <root-id>` shows the steps. Note the id of the `implement` step.

## Where the spec's beads go

- The molecule root is a child of the spec's feature epic. `speckit_start` puts it
  there. For an older run that has no parent, it asks first.
- Tasks go under the molecule's `implement` step, never directly under the epic.
- Never link the epic to a step of its own molecule with `blocks`. The parent link
  already relates them, and that edge turns the nesting into a cycle.
- bd marks every child of a blocked epic blocked. Thus a `blocks` edge on an epic
  with a live molecule hides every step of that molecule from `bd ready`.
  Order specced epics with a `related` edge and a note on both epics instead.
- Put the real order between specs on task edges. The consuming task blocks on the
  producing task, or on its contract bead.
- When the waiting epic has no live molecule, an epic-to-epic `blocks` edge is safe.

## Write the task graph

Where `/speckit.tasks` says to write `tasks.md`, write `specs/<NNN-slug>/tasks.graph.json`
with the same breakdown:

```json
{
  "nodes": [
    {
      "key": "T001",
      "title": "Add the parser",
      "description": "What to change and where.",
      "parent_id": "<implement-step-id>",
      "spec_id": "<NNN-slug>",
      "acceptance_criteria": "The observable result that proves it done."
    },
    {
      "key": "T002",
      "title": "Wire the parser into the CLI",
      "parent_id": "<implement-step-id>",
      "spec_id": "<NNN-slug>",
      "acceptance_criteria": "The CLI reads its input through the parser.",
      "metadata": { "execution_agent_type": "<agent>" }
    }
  ],
  "edges": [{ "from_key": "T002", "to_key": "T001", "type": "blocks" }]
}
```

| Field | Rule |
| --- | --- |
| `key` | Unique within the file. Reuse the task ids of the upstream breakdown (`T001`). |
| `parent_id` | The implement step's id, on every node. |
| `spec_id` | The spec id, on every node. `bd list --spec` and `bd query` find tasks by it. |
| `acceptance_criteria` | On every node. Name an observable result, not an activity. |
| `metadata` | Routing only, such as `execution_agent_type` where the project routes tasks to named agents. Leave it out otherwise. |
| `edges` | Top level. `from_key` waits for `to_key`. Add an edge only for a true dependency. Tasks that the breakdown marks `[P]` get none. |

## Create and read back

1. `bd create --graph specs/<NNN-slug>/tasks.graph.json --dry-run --json`. Fix every
   error and warning first: `bd` drops unknown fields with a warning.
2. `bd create --graph specs/<NNN-slug>/tasks.graph.json --json`. It prints the bead id
   of each key.
3. `bd list --parent <implement-step-id> --json`. Compare each task with the file:
   - the title and `spec_id`
   - the acceptance criteria
   - the dependencies
4. Report the bead ids.

A second live create adds every node again. After a failed create, read the tasks back
first. Then add only the missing tasks, one at a time.

## Change tasks later

- Add a task: `bd create "<title>" --parent <implement-step-id> --spec-id <NNN-slug> --acceptance "<criteria>" --json`.
- Add a dependency: `bd dep add <waiting-id> <prerequisite-id>`.
- Fix coverage or wording, as `/speckit.analyze` findings ask: `bd update <id> --acceptance "…"` or `--description "…"`.
- Read the tasks wherever a command reads `tasks.md`: `bd list --parent <implement-step-id> --json`.

The graph file is input to one create. Beads holds the state afterwards, so do not edit
the file to record progress.

## User stories as features

A spec's user stories can ship as separate changes. In that case, each story becomes
one `beads-feature` molecule under the run's implement step. The feature carries the
story's own design, tests, docs, review and delivery. A spec that ships as one change
keeps its tasks directly under the implement step.

1. Check that `bd formula list` shows `beads-feature`. If it does not, install it
   with the beads plugin's `beads_formulas` tool.
2. For each story, bond a feature under the implement step:
   `bd mol bond beads-feature <implement-step-id> --type parallel --pour --ref us<N> --var title="US<N> <story>"`.
   When the spec does not ask for tests, add `--var tdd=no`.
3. Claim the feature root and give it the spec id:
   `bd update <root> --claim --spec-id <NNN-slug>`. bd titles the root from `title`.
4. In `tasks.graph.json`, set each task's `parent_id` to its story feature's
   `implement` step. Set it to the feature's `tests` step for the story's test tasks.
5. Read the tasks back with `bd query 'spec_id="<NNN-slug>"' --json`. A query by
   `spec_id` reaches every depth. `bd list --parent <implement-step-id>` lists the
   story features only, not their tasks.

The run's implement step closes after every story feature closes. When plan.md
already covers a story's design, close its design step with a note naming plan.md.

## Release slices

When `bd config get release.model` prints `rc`, the ledger plans each release as
slices. Read the beads plugin's `beads-ledger` skill, `references/release-slices.md`,
first. For a spec, that means:

- Create the spec's feature epic and run root with `release:backlog` when no slice
  is known yet. When the slice is not known, ask the maintainer.
- At `/speckit.plan`, schedule the epic into the slice that the spec finishes in.
  Schedule the run root into the same slice or an earlier one. Use the procedure in
  "Move a bead to another slice" of the reference, so the label and the cut edge
  change together.
- Give tasks in `tasks.graph.json` no slice labels. They follow their feature.
- A story feature bonded under the implement step carries its own slice, never later
  than its epic's.

## Work the tasks

`bd ready` picks work, `bd update <id> --claim` claims it and `bd close <id> --reason "<evidence>"`
closes it. Keep the implement step open until you close its last child.

## Never

- Write `tasks.md` to get past a check. Skip `check-prerequisites.sh --require-tasks` and
  read the beads instead.
- Mirror the tasks into a second tracker. The plugin refuses the taskstoissues commands.
  Link an existing GitHub issue with `bd update <id> --external-ref gh-<number>` instead.
