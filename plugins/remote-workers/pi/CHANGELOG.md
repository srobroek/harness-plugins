## remote-workers [1.5.0](https://github.com/srobroek/harness-plugins/compare/remote-workers--v1.4.2...remote-workers--v1.5.0) (2026-12-06)

### Features

* **remote-workers:** remote twins for coder, mechanic, researcher and code-reviewer, and a launch gate that picks them ([40fb5da](https://github.com/srobroek/harness-plugins/commit/40fb5dae7b76cf09b02f6101d085323f40055190)), closes [nicobailon/pi-subagents#3446](https://github.com/nicobailon/pi-subagents/issues/3446) [#3447](https://github.com/srobroek/harness-plugins/issues/3447)

## remote-workers [1.4.2](https://github.com/srobroek/harness-plugins/compare/remote-workers--v1.4.1...remote-workers--v1.4.2) (2026-12-06)

### Bug Fixes

* **remote-workers:** provision skips bd bootstrap when the ledger already answers ([1d3b3d0](https://github.com/srobroek/harness-plugins/commit/1d3b3d090e1618138c66152568b673f6c0793563))

## remote-workers [1.4.1](https://github.com/srobroek/harness-plugins/compare/remote-workers--v1.4.0...remote-workers--v1.4.1) (2026-12-06)

### Bug Fixes

* **remote-workers:** reject blank arch; warn on failed package listing ([#386](https://github.com/srobroek/harness-plugins/issues/386)) ([07c6989](https://github.com/srobroek/harness-plugins/commit/07c6989f4ecea8a41d530a918627038bb5cae3f6))

## remote-workers [1.4.0](https://github.com/srobroek/harness-plugins/compare/remote-workers--v1.3.0...remote-workers--v1.4.0) (2026-12-06)

### Features

* **remote-workers:** advisory doctor checks ([#384](https://github.com/srobroek/harness-plugins/issues/384)) ([981554e](https://github.com/srobroek/harness-plugins/commit/981554e481262c192d1863f54b8fb2211710601a))

## remote-workers [1.3.0](https://github.com/srobroek/harness-plugins/compare/remote-workers--v1.2.2...remote-workers--v1.3.0) (2026-12-05)

### Features

* **remote-workers:** pick filters by arch and spreads equal hosts by lanes ([#380](https://github.com/srobroek/harness-plugins/issues/380)) ([d264f8a](https://github.com/srobroek/harness-plugins/commit/d264f8a29e7cc43f3793003d891dc797a79c993f))

## remote-workers [1.2.2](https://github.com/srobroek/harness-plugins/compare/remote-workers--v1.2.1...remote-workers--v1.2.2) (2026-12-05)

### Bug Fixes

* **remote-workers:** audit fixes for doctor probe, v2 plan and pick ([#347](https://github.com/srobroek/harness-plugins/issues/347)) ([76e18d0](https://github.com/srobroek/harness-plugins/commit/76e18d0e99377b8b483c02d4f5e780c3b6e1891a))

## remote-workers [1.2.1](https://github.com/srobroek/harness-plugins/compare/remote-workers--v1.2.0...remote-workers--v1.2.1) (2026-12-05)

### Bug Fixes

* **remote-workers:** report the run's deadline when it cuts off the hc run launch ([#343](https://github.com/srobroek/harness-plugins/issues/343)) ([bc8e8ad](https://github.com/srobroek/harness-plugins/commit/bc8e8ad0a7636dbef84793ec48de4525caecd33a))

## remote-workers [1.2.0](https://github.com/srobroek/harness-plugins/compare/remote-workers--v1.1.0...remote-workers--v1.2.0) (2026-12-05)

### Features

* **remote-workers:** reach machines through hc, long steps through hc run ([#337](https://github.com/srobroek/harness-plugins/issues/337)) ([548991a](https://github.com/srobroek/harness-plugins/commit/548991a48674bff048fb09e9bd821d0c928f0b9d))

## remote-workers [1.1.0](https://github.com/srobroek/harness-plugins/compare/remote-workers--v1.0.2...remote-workers--v1.1.0) (2026-12-05)

### Features

* **beads:** fold the beads skills into one beads-guide skill ([#306](https://github.com/srobroek/harness-plugins/issues/306)) ([dac13cb](https://github.com/srobroek/harness-plugins/commit/dac13cb58841044c37e63d22aa40a1b7cdc70f54))

### Bug Fixes

* **safety:** retire the safety gates and make child-gate drift advisory ([#293](https://github.com/srobroek/harness-plugins/issues/293)) ([40cc654](https://github.com/srobroek/harness-plugins/commit/40cc65407c87adade0a3687de2fb4a7ff177cb00))

## remote-workers [1.0.2](https://github.com/srobroek/harness-plugins/compare/remote-workers--v1.0.1...remote-workers--v1.0.2) (2026-12-03)

### Bug Fixes

* **kit:** bump @srobroek/harness-kit to 1.11.1 (prereq probe timeout) ([206f2c4](https://github.com/srobroek/harness-plugins/commit/206f2c4c6c0dee08d9f06977db78f778b2fd1bf6))

## remote-workers [1.0.1](https://github.com/srobroek/harness-plugins/compare/remote-workers--v1.0.0...remote-workers--v1.0.1) (2026-12-03)

### Bug Fixes

* pass IdentityAgent=SSH_AUTH_SOCK so socket paths with spaces work ([001a869](https://github.com/srobroek/harness-plugins/commit/001a869c2806c5a30511eb73f5988b29c83aecd1))

## remote-workers 1.0.0 (2026-12-03)

### Features

* **remote-workers:** rename the offload plugin to remote-workers ([96c5948](https://github.com/srobroek/harness-plugins/commit/96c5948985d797de427c23fb5b4071a2dce10063))

## offload 1.0.0 (2026-12-03)

### Features

* **offload:** run leaf agents on Herdr saved machines ([6810092](https://github.com/srobroek/harness-plugins/commit/6810092829fc715d000d4dbca064f3fd13e2446d))
