## secret-store [2.0.4](https://github.com/srobroek/harness-plugins/compare/secret-store--v2.0.3...secret-store--v2.0.4) (2026-12-05)

### Bug Fixes

* **secret-store:** the partial-success recovery command keeps the approved config and directory ([#369](https://github.com/srobroek/harness-plugins/issues/369)) ([b63d0b3](https://github.com/srobroek/harness-plugins/commit/b63d0b3980ca5999227db105414b5e55c9db1bb7))

## secret-store [2.0.3](https://github.com/srobroek/harness-plugins/compare/secret-store--v2.0.2...secret-store--v2.0.3) (2026-12-05)

### Bug Fixes

* **lib:** settle a subprocess whose pipe a descendant holds, and verify cut-off mutations ([#342](https://github.com/srobroek/harness-plugins/issues/342)) ([8fd6bd8](https://github.com/srobroek/harness-plugins/commit/8fd6bd8df1c19fab2618a0965c620093aa1444c6))

## secret-store [2.0.2](https://github.com/srobroek/harness-plugins/compare/secret-store--v2.0.1...secret-store--v2.0.2) (2026-12-05)

### Bug Fixes

* **safety:** retire the safety gates and make child-gate drift advisory ([#293](https://github.com/srobroek/harness-plugins/issues/293)) ([40cc654](https://github.com/srobroek/harness-plugins/commit/40cc65407c87adade0a3687de2fb4a7ff177cb00))

## secret-store [2.0.1](https://github.com/srobroek/harness-plugins/compare/secret-store--v2.0.0...secret-store--v2.0.1) (2026-12-04)

### Bug Fixes

* **secret-store:** give the 1Password CLI a real stdin pipe ([#299](https://github.com/srobroek/harness-plugins/issues/299)) ([3f987f5](https://github.com/srobroek/harness-plugins/commit/3f987f56073f770b5c1f8bad4ee09ab16ed604d8))

## secret-store [2.0.0](https://github.com/srobroek/harness-plugins/compare/secret-store--v1.0.2...secret-store--v2.0.0) (2026-12-04)

### ⚠ BREAKING CHANGES

* **beads:** @srobroek/pi-safety no longer ships child-gates or
child-gates-plan.js. Install @srobroek/pi-child-gates for them.

* chore: update bun.lock for the child-gates workspace

### Bug Fixes

* **beads:** escaped quotes and cd prefix in gates; child-gates as its own package ([21cb2eb](https://github.com/srobroek/harness-plugins/commit/21cb2eb1917d4473e5c250155962e6b9a7441c13))

## secret-store [1.0.2](https://github.com/srobroek/harness-plugins/compare/secret-store--v1.0.1...secret-store--v1.0.2) (2026-11-24)

## secret-store [1.0.1](https://github.com/srobroek/harness-plugins/compare/secret-store--v1.0.0...secret-store--v1.0.1) (2026-11-24)

### Bug Fixes

* **secret-store:** describe 1Password and fnox as the supported backends ([fa4518c](https://github.com/srobroek/harness-plugins/commit/fa4518cd14a69ebce1320556fbf1a27ab51bd176))

## secret-store 1.0.0 (2026-11-24)

### Features

* **secret-store:** ship the safety_secret_store tool as its own plugin ([85c8ec7](https://github.com/srobroek/harness-plugins/commit/85c8ec73312cb3d77ef72c46396b98f3f56cc5d3))
