# ratchet-toy

A toy benchmark for the ratchet plugin. `bench.mjs` runs a loop whose length is the constant in
`src/constant.mjs` and prints `METRIC work_units=<n>`. Lowering the constant is an improvement,
raising it a regression, and editing a comment changes nothing.

`tests/ratchet-e2e.test.ts` copies this directory into a temporary git repository and runs a whole
ratchet run on it with a scripted analyzer.
