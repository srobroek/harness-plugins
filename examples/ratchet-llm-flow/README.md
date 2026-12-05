# ratchet-llm-flow

A fixture for the ratchet end-to-end test: an LLM flow with 20 cases and no real model.

- `cases.mjs`: 20 questions in 4 categories.
- `model.mjs`: a deterministic fake model. It answers a question only when `src/prompt.txt` names its category on the `handle:` line. Cost and latency grow with the prompt length.
- `grader.mjs`: scores `pass` and the `schema_valid` gate.
- `flow.mjs`: the harness. One execution per case and rep; it writes `pass`, `cost_usd` and `latency_s` to `$RATCHET_OUT/results.jsonl`.
- `src/prompt.txt`: the file a ratchet run changes.

Run a case by hand:

```sh
RATCHET_CASE=c02 RATCHET_REP=0 RATCHET_OUT=/tmp/out node flow.mjs && cat /tmp/out/results.jsonl
```

`tests/ratchet-llm-e2e.test.ts` drives a whole run on it: split, a `latency_s` guard, a `cost_usd` guard and `max_usd`.
