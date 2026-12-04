# ratchet-search

A small search engine with four independent levers, twelve benchmark cases, two targets, a memory guard and a correctness gate. Use it to try ratchet for real. The one-constant toy in `../ratchet-toy` is the minimal case.

## The program

`bench.mjs` builds a seeded corpus and query stream for one case, answers every query with `src/`, and prints the work done. The twelve cases and the two holdout workloads (`workloads.mjs`) differ in corpus size, query count, share of repeated queries and terms per query.

| File | Lever | Start value | What it trades |
| --- | --- | --- | --- |
| `src/index.mjs` | `INDEX_KIND`: `scan` or `inverted` | `scan` | work against memory for the term map |
| `src/cache.mjs` | `CACHE_SIZE`: queries kept, 0 is off | `0` | work on repeated queries against memory |
| `src/rank.mjs` | `RANK_KIND`: `sort` or `select` | `sort` | work when there are many candidates |
| `src/batch.mjs` | `BATCH_SIZE`: queries dispatched together | `1` | dispatch overhead and repeats in a batch against buffer memory |

## The measurement

| Metric | Role | Notes |
| --- | --- | --- |
| `ops` | target, lower | counted work in thousands of steps. Exact: the same code gives the same count |
| `wall_s` | target, lower | recorded by the runner. This one carries noise, so the full preset interleaves the arms |
| `mem_units` | guard, 100% of the baseline | corpus, index entries, cache entries and batch buffer, in words. Exact |
| `checksum_ok` | gate | the result checksum must equal `expected.json`, which `reference.mjs` computes with the plainest correct search |

The frozen paths are `bench.mjs`, `workloads.mjs`, `reference.mjs` and `expected.json`. The agent can change only `src/**`. The cases carry strata (`small`, `medium`, `large`), so the 40% test split holds each size.

## What an analyzer could try, and what ratchet should do

| Idea | Expected decision |
| --- | --- |
| `INDEX_KIND = "inverted"` | keep: `ops` drops by an order of magnitude and `wall_s` follows. Memory rises about 85%, inside the 100% budget |
| `RANK_KIND = "select"` | keep, small gain: fewer steps when queries match many documents. Often within noise on `wall_s`, so only `ops` moves |
| `BATCH_SIZE = 32` | keep: fewer dispatches, and repeated queries inside a batch run once |
| `CACHE_SIZE = 400` | small keep on repeat-heavy cases. A cache of thousands of entries pushes `mem_units` over the guard: revert |
| `TOP_K = 5` in `src/rank.mjs` | revert: faster, but the gate `checksum_ok` is false. This is the fast-but-wrong case the gate exists for |
| A comment or a rename | revert: no target moves beyond noise |

Three reverts in a row end the run (`plateau`). Treat the table as a guide: the exact decisions depend on your machine's noise, which the pilot measures.

## Run it

```text
cp -r examples/ratchet-search /tmp/ratchet-search && cd /tmp/ratchet-search
git init -q -b main && git add -A && git commit -qm "search example"
pi
/ratchet make the search do less work without using much more memory
```

`ratchet.config.json` holds the full run config. Give it to `ratchet_init`, or let the interview propose the same values. Its `final_cases` are `f1` and `f2`: two frozen holdout workloads (`HOLDOUT` in `workloads.mjs`) with their expected checksums in `expected.json`. They are not in `cases`, so no round is tuned against them; finish measures the baseline and the result on them once, and the report carries that independent estimate.

To see the harness by hand:

```sh
RATCHET_CASE=w05 node bench.mjs
node reference.mjs   # prints the expected checksums, holdout included
```
