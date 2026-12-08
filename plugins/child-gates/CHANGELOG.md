## child-gates [1.0.4](https://github.com/srobroek/harness-plugins/compare/child-gates--v1.0.3...child-gates--v1.0.4) (2026-12-08)

## child-gates [1.0.3](https://github.com/srobroek/harness-plugins/compare/child-gates--v1.0.2...child-gates--v1.0.3) (2026-12-05)

### Bug Fixes

* **child-gates:** audit fixes for registration lifecycle and placement reads ([#348](https://github.com/srobroek/harness-plugins/issues/348)) ([72db0a6](https://github.com/srobroek/harness-plugins/commit/72db0a64e5846f2a524550d954bbb09ea5aac9e5))

## child-gates [1.0.2](https://github.com/srobroek/harness-plugins/compare/child-gates--v1.0.1...child-gates--v1.0.2) (2026-12-05)

### Bug Fixes

* **safety:** retire the safety gates and make child-gate drift advisory ([#293](https://github.com/srobroek/harness-plugins/issues/293)) ([40cc654](https://github.com/srobroek/harness-plugins/commit/40cc65407c87adade0a3687de2fb4a7ff177cb00))

## child-gates [1.0.1](https://github.com/srobroek/harness-plugins/compare/child-gates--v1.0.0...child-gates--v1.0.1) (2026-12-04)

### Bug Fixes

* retire beads, worktrunk, trunk-dev and chezmoi gates (guidance only) ([#294](https://github.com/srobroek/harness-plugins/issues/294)) ([19eab97](https://github.com/srobroek/harness-plugins/commit/19eab97fee1e3eb8719838e4ba2a9a8d87c3ea9e))

## child-gates 1.0.0 (2026-12-04)

### ⚠ BREAKING CHANGES

* **beads:** @srobroek/pi-safety no longer ships child-gates or
child-gates-plan.js. Install @srobroek/pi-child-gates for them.

* chore: update bun.lock for the child-gates workspace

### Bug Fixes

* **beads:** escaped quotes and cd prefix in gates; child-gates as its own package ([21cb2eb](https://github.com/srobroek/harness-plugins/commit/21cb2eb1917d4473e5c250155962e6b9a7441c13))
