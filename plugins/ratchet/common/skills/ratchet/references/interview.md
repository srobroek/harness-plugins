# Setup interview

Read the code first. Find the entry command and the files that hold the cases and the grader. Then ask
the user all the questions below in one round. Propose a default for each question from what you found.
Then the user can answer each question with "yes".

## Questions

1. Process.: What does the run improve? Which command measures it? The plugin runs the command once
   for each variant, case and rep, in the run worktree. The command follows `references/contract.md`.
2. Cases.: What inputs does the process take? A script that prints numbers is one case. Its id is
   `default`. List the ids. A separate final set (`final_cases`) is optional: cases that are not in `cases`,
   measured once at finish on the baseline and the result, as an independent estimate.
3. Metrics.: Name each metric. Give its direction, `higher` or `lower`. Give its role.
4. Paths.: Which globs may change? Name them in `change_paths`. Which globs does the plugin freeze? Name them
   in `frozen_paths`. Freeze the harness command, the cases and the grader.
5. Policy.: Use `ratchet` for one result. Use `frontier` when two or more targets trade off and the user
   wants to choose among the trade-offs at finish. `frontier` has these optional settings: `cap` (default 5),
   `parent` (`least-explored` or `bandit`), `remeasure_every` (default 5) and `bandit_min_children` (default 2).
6. Rigor.: Choose `light`, `medium` or `full`. The default is `full`. The pilot shows the cost of each.
7. Stop rules.: Ask for these values:
   - the plateau (default 3 reverts in a row)
   - `max_rounds` (default 20)
   - `max_wall` (default 8h)
   - `max_usd` (default none)
8. Pull request.: The plugin does not open one yet. Use `off`; the user opens it from the run branch.

## Metric roles

| Role | Meaning |
| --- | --- |
| `target` | The run tries to improve it. One target must improve. No target may get worse. |
| `guard` | It may get worse within a budget. The budget is `5%` or an absolute number. |
| `gate` | A true or false value. It must be true in every scored slot. |
| `track` | The report shows it. It has no effect on a decision. |

The default direction is `lower` for these names:

- `wall_s`, `latency_s` and `cost_usd`
- a name that ends in `_ms`
- a name that ends in `_s`
- a name that ends in `_bytes`
- a name that ends in `_kb`

All other names default to `higher`. Ask the user to confirm each direction.

## Rigor presets

| Preset | Reps | Intervals | Split |
| --- | --- | --- | --- |
| `light` | 1 | Off. The gate uses point estimates and a minimum effect. | None |
| `medium` | 3 | 95% | None |
| `full` | 5 | 95% | 40% test, from 10 cases |

With `light`, a kept change can be noise. Tell the user.

## From answers to `ratchet_init`

Map each answer to a config field:

- `run`, `goal` and `command`
- `cases`
- `metrics`
- `change_paths` and `frozen_paths`
- `rigor`, `stop` and `pr` (`ready`, the default, `draft` or `off`: the setup packet shows it, and the approval lets finish open it)
- `final_cases`, only when the user supplied them
- `prices`


- Pick a run id such as `bundle-size-2026-12-04`.
- If one execution handles all cases and reads `RATCHET_CASES_FILE`, set `batch: true`.
- If you set `max_usd`, add `prices` for each model that pi's registry does not price. Prices are USD per
  million tokens.

## Warnings to give

- An infrastructure process deploys when the command runs. The plugin cannot revert more than git can.
- A relative guard budget needs a baseline mean other than 0. Use an absolute budget otherwise.
