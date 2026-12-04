// Toy benchmark for ratchet. It does `ITERATIONS` rounds of arithmetic, so its runtime follows the
// constant in src/constant.mjs, and it reports the work done as a METRIC line. The count is exact,
// so a test does not depend on timing noise; `wall_s` is recorded by the runner as well.
import { ITERATIONS } from "./src/constant.mjs"

let x = 0
for (let i = 0; i < ITERATIONS; i++) x = (x + i * i) % 1_000_003
console.log(`METRIC work_units=${ITERATIONS / 1000}`)
console.log(`METRIC checksum=${x >= 0 ? 1 : 0}`)
