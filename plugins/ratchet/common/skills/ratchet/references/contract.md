# Measurement contract for harness authors

The harness is a command. The plugin runs it once for each variant, case and rep. It runs the command in
the run worktree, at the commit of the variant.

## Environment

| Variable | Value |
| --- | --- |
| `RATCHET_RUN` | The run id |
| `RATCHET_VARIANT` | `baseline`, `v1`, and so on |
| `RATCHET_CASE` | The case id. A single-case script gets `default`. |
| `RATCHET_REP` | The rep number, from 0 |
| `RATCHET_OUT` | The directory for the output of this execution |
| `RATCHET_TRACE` | `1` for a train case when the run needs traces. Else `0`. |
| `RATCHET_CASES_FILE` | Batch mode only: a file with one case id on each line |

## Output, form 1: JSONL rows

Use this form for most harnesses. Write the rows to `$RATCHET_OUT/results.jsonl`:

```json
{"case": "inbox-17", "rep": 0, "metrics": {"pass": 1, "latency_s": 2.4}, "gates": {"schema_valid": true}, "model": "anthropic/claude-sonnet-5", "usage": {"input": 1830, "output": 212}, "cost_usd": null, "status": "ok"}
```

- `case` and `rep` match the scheduled slot. A row for another slot is an error.
- `metrics` holds numbers only. Write a boolean grade as 0 or 1.
- `gates` holds booleans. A variant stays only when each gate is true.
- `model`, `usage` and `cost_usd` are optional. They feed the limit on cost in USD.
- `status` is `ok` or `truncated`.

If an execution gives no scorable output, write a row with a `class` field to `$RATCHET_OUT/errors.jsonl`.
Do not write a row to `results.jsonl`. An API error after retries is an example. A timeout and a grader
crash are other examples. A slot that has only errors forces a new run of that slot. The gate rejects
such a slot until a scored row exists.

## Output, form 2: METRIC lines

A single-case script can skip `results.jsonl`. It prints these lines to stdout or stderr:

- `METRIC <name>=<number>` sets a metric.
- `GATE <name>=pass` or `GATE <name>=fail` sets a gate.
- The exit code sets a gate named `exit_ok`.

## Built-in metric

The plugin records `wall_s` for each execution. A metric of the same name from the command wins.

## Traces

For a train case, the command can write `$RATCHET_OUT/trace.json`. It holds a list of `{role, content}`
messages. The command can also write files under `$RATCHET_OUT/trace/`. The analyzer reads them.

Never write traces for a test case. The gate rejects a variant when a test-case output directory holds
traces.

## Rules

- Make the command deterministic in its inputs. Leave only the noise that you want to measure.
- Do not write in the run directory `<git-common-dir>/ratchet/<run>/` (its path is in the `ratchet_init` result and in `ratchet_status`). Do not name it in a shell command. You may read `status.md` and `report.md` there.
- `$RATCHET_OUT` is not inside any git repository, and the harness env sets `GIT_CEILING_DIRECTORIES` to the ratchet directory. Run `git` there with `git -C <worktree>`, not by relying on the current directory.
- Finish each execution inside the configured timeout.
