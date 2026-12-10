## child-gates [1.0.5](https://github.com/srobroek/harness-plugins/compare/child-gates--v1.0.4...child-gates--v1.0.5) (2026-12-10)

### Bug Fixes

* restore standalone pi-subagents support and drop Kiro Crew routes ([#477](https://github.com/srobroek/harness-plugins/issues/477)) ([33119e2](https://github.com/srobroek/harness-plugins/commit/33119e24b981fd3b9cc4cef51457b5d18568cc94)), references [#453](https://github.com/srobroek/harness-plugins/issues/453) [#454](https://github.com/srobroek/harness-plugins/issues/454) [414-#418](https://github.com/414-/issues/418) [#425](https://github.com/srobroek/harness-plugins/issues/425) [#434](https://github.com/srobroek/harness-plugins/issues/434) [#435](https://github.com/srobroek/harness-plugins/issues/435) [437-#446](https://github.com/437-/issues/446) [#450](https://github.com/srobroek/harness-plugins/issues/450) [#456](https://github.com/srobroek/harness-plugins/issues/456) [#459](https://github.com/srobroek/harness-plugins/issues/459) [#417](https://github.com/srobroek/harness-plugins/issues/417) [#422](https://github.com/srobroek/harness-plugins/issues/422) [#423](https://github.com/srobroek/harness-plugins/issues/423) [#412](https://github.com/srobroek/harness-plugins/issues/412) [#424](https://github.com/srobroek/harness-plugins/issues/424) [#421](https://github.com/srobroek/harness-plugins/issues/421) [#462](https://github.com/srobroek/harness-plugins/issues/462)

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
