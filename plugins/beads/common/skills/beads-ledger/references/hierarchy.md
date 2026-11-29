# Epic, feature, task

Split an epic that ships as more than one change into features. Each feature is one
`beads-feature` molecule with these steps:

- design
- tests, only with `tdd=yes`, the default
- implement, which holds the feature's tasks
- docs, for the project's docs
- review, which holds one child per finding
- deliver

```text
epic                               bd epic
└── <feature>                      beads-feature molecule, bonded under the epic
    ├── design
    ├── tests                      only with tdd=yes
    ├── implement
    │   └── <task> ...             the feature's tasks
    ├── docs                       the project's docs, not only the feature's
    ├── review
    │   └── <finding> ...          one child per review finding
    └── deliver                    lands the change; files flag follow-ups
```

## Install the formula

- On OpenCode and pi, call `beads_formulas`. It copies `beads-feature` into the
  `.beads/formulas/` of the session's pinned store, or of `workspace`.
- On Claude Code, copy `formulas/beads-feature.formula.toml` from this plugin's
  directory into `.beads/formulas/`.

## Create a feature

1. Bond it under the epic:
   `bd mol bond beads-feature <epic> --type parallel --pour --ref <slug> --var title="<feature>"`.
2. For a spike, add `--var tdd=no`. That drops the tests step.
3. Read the root id from `id_mapping["beads-feature"]`. It reads `<epic>.<slug>`.
4. Run `bd update <root> --claim --title "<feature>"`. A bond names the root after
   the formula, and `bd mol bond` has no title flag.
5. File the feature's tasks with `parent_id` set to the feature's `implement` step.
6. Under `tdd=yes`, file the acceptance-test tasks under the `tests` step.

Give each feature its own `--ref`. A reused ref merges the second bond into the
first feature, and bd gives no error.

## Work a feature

- `design`: decide the approach. When a plan already covers it, close the step
  with a note that names the plan.
- `tests`: write the failing acceptance tests first. When they fail for the missing
  behavior, not for setup errors, close the step.
- `implement`: work the tasks. bd refuses to close a step with an open child, so
  the step closes after its last task.
- `docs`: update the project's docs to match the change:
  - the README and docs/
  - AGENTS.md and the skills
  - help text

  Close the step with a note that lists the files, or says why none changed.
- `review`: review code, tests and docs together. File each finding with
  `bd create --parent <review-step>`. The review step closes only after its last
  finding closes. Deliver stays out of `bd ready` until that point.
- `deliver`: land the change. If the PR's `Flag:` line names a flag, file its
  enable task and its remove task under the epic.
- After deliver, close the feature root. bd does not close it for you.

## Order between features

- Put the order on task edges. The consuming task blocks on the producing task,
  or on its contract bead. See [contracts-and-stubs.md](contracts-and-stubs.md).
- Never add `blocks` between two features.
- Never add `blocks` between an epic and its features.
- bd marks every child of a blocked parent blocked. A `blocks` edge on a feature
  thus freezes its design step too.

## SpecKit

A SpecKit run is a molecule under its feature epic. A spec's user stories can ship
as separate changes. In that case, bond one `beads-feature` per story under the run's
`implement` step, with `--ref us<N>`. File each story's tasks under its feature's
steps. The `speckit-ledger` skill of the speckit-beads plugin gives the commands.
