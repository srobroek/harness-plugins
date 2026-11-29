# Epic, feature, task

Split an epic that ships as more than one change into features. Each feature is one
`beads-feature` molecule with these steps:

- design
- tests, only with `tdd=yes`, the default
- implement, which holds the feature's tasks
- docs, for the project's docs
- review, which holds one child per finding
- signoff, a human gate, only with `signoff=yes`, the default
- deliver

```text
epic                               bd epic
└── <feature>                      beads-feature molecule, bonded under the epic
    ├── design                     implementer-high
    ├── tests                      implementer; only with tdd=yes
    ├── implement                  operator closes it after its tasks
    │   └── <task> ...             the feature's tasks, each with its own route
    ├── docs                       implementer; the project's docs
    ├── review                     code-reviewer; passes until one finds nothing
    │   └── <finding> ...          one child per finding, routed to its fixer
    ├── signoff                    human gate; only with signoff=yes
    └── deliver                    shepherd; lands the change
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
3. To land without a human sign-off, add `--var signoff=no`. That drops the gate.
4. Read the root id from `id_mapping["beads-feature"]`. It reads `<epic>.<slug>`.
5. Claim the root: `bd update <root> --claim`. bd titles it from the `title` var.
6. File the feature's tasks with `parent_id` set to the feature's `implement` step.
7. Under `tdd=yes`, file the acceptance-test tasks under the `tests` step.

Give each feature its own `--ref`. A reused ref merges the second bond into the
first feature, and bd gives no error.

## Work a feature

Each step names its agent in `metadata.execution_agent_type`. The beads plugin's
`bead-agent-routing` gate blocks a spawn to a different agent.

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
- `review`: review code, tests and docs together, in passes. See the review loop.
- `signoff`: show the person the change and the review verdict. Wait for the
  person's approval. Then run `bd gate resolve <root>.gate-signoff`.
  After that, close the step.
- `deliver`: land the change. If the PR's `Flag:` line names a flag, file its
  enable task and its remove task under the epic.
- After deliver, close the feature root. bd does not close it for you.

## The review loop

1. The reviewer files each finding as a child of the review step. It sets the
   finding's `execution_agent_type` to the fixing agent, for code `implementer`.
2. The reviewer records the pass: `bd update <review-step> --set-metadata review_pass=<N>`.
3. The fixing agents work the findings. The review step stays open, because bd
   refuses to close a step with an open child.
4. A fix can change behavior that the docs describe. That fix also updates those
   docs, by the docs step's scope, and names the changed files on its finding.
5. After the fixing agents close every finding, the reviewer runs the next pass.
   That pass covers the docs again.
6. A pass that files no finding closes the review step.
7. After pass 3 with open findings, stop. Hand the step to the person.

A bd `loop` cannot do this. bd expands a `count` or `range` loop at pour time.
For an `until` loop, bd pours one pass with a `loop:` label, and nothing in bd
runs the next pass.

## Find steps across features

Every step has the label `feature:<step>`. For example,
`bd ready --label feature:review` lists every review that waits, in every feature.
Before 1.4.0, bd does not fill variables into labels, so a label cannot name the
feature (gastownhall/beads#5754).

## Routing and assignee

Route with `metadata.execution_agent_type`, never with a step's `assignee`.

- A preset assignee blocks `bd update --claim` for everyone else.
- Before 1.4.0, bd also leaves `{{var}}` unexpanded in `assignee`.
- The assignee records who holds the claim. `--claim` sets it from `BD_ACTOR`.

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
SpecKit steps carry `speckit:<step>` labels, such as `speckit:review`.
