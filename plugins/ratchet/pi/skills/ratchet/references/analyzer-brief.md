# Analyzer brief

The analyzer is a new subagent in each round. It proposes one change. Give it this brief and the output
of `ratchet_train_view`. Give it nothing else.

## What the analyzer sees

- The output of `ratchet_train_view`. It holds these items:
  - the train rows
  - the train trace paths
  - the history of the targets for each case
  - the diff against the baseline
  - the reverted attempts with their reasons
- The change paths and the frozen paths.
- The targets and the guards.

**Test data is never in the view of the analyzer.** The view holds no test row, no test output and no
test case id. It holds no result from the test split. A reason from the test split reads `not kept`.

If the view has a test case id, stop. Tell the user. Do not pass the view on.

## Brief

Give the analyzer this text:

> You improve one measurable process. Read the train rows and the traces. Find one behavior that costs
> the target metric. Propose one change that fixes it. Touch the change paths only. Never touch a frozen
> path. Read why each reverted attempt failed. Do not repeat one.
>
> You see training data only. Return one JSON object in the CHANGE schema. Return no other text.

## CHANGE output schema

```json
{
  "behavior": "one sentence: what costs the target",
  "evidence": [{ "source": "path of a train row or trace", "quote": "the line that shows it" }],
  "change": "a unified diff, or exact edit instructions",
  "expected_regressions": ["train case ids or metric names"]
}
```

- `behavior` holds one sentence.
- `evidence` holds at least one entry. Each entry comes from a train row or a trace.
- `change` holds one idea. If the change mixes unrelated ideas, ask the analyzer again.
- `expected_regressions` names train case ids and metric names only.

## Stall brief

For a stall, ask the analyzer to classify the remaining train failures. Ask for this object:

```json
{ "classification": "artifact_gap", "why": "one sentence" }
```

`references/round.md` defines the five values of `classification`.
