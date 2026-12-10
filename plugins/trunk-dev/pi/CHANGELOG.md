## trunk-dev [2.1.4](https://github.com/srobroek/harness-plugins/compare/trunk-dev--v2.1.3...trunk-dev--v2.1.4) (2026-12-10)

### Bug Fixes

* restore standalone pi-subagents support and drop Kiro Crew routes ([#477](https://github.com/srobroek/harness-plugins/issues/477)) ([33119e2](https://github.com/srobroek/harness-plugins/commit/33119e24b981fd3b9cc4cef51457b5d18568cc94)), references [#453](https://github.com/srobroek/harness-plugins/issues/453) [#454](https://github.com/srobroek/harness-plugins/issues/454) [414-#418](https://github.com/414-/issues/418) [#425](https://github.com/srobroek/harness-plugins/issues/425) [#434](https://github.com/srobroek/harness-plugins/issues/434) [#435](https://github.com/srobroek/harness-plugins/issues/435) [437-#446](https://github.com/437-/issues/446) [#450](https://github.com/srobroek/harness-plugins/issues/450) [#456](https://github.com/srobroek/harness-plugins/issues/456) [#459](https://github.com/srobroek/harness-plugins/issues/459) [#417](https://github.com/srobroek/harness-plugins/issues/417) [#422](https://github.com/srobroek/harness-plugins/issues/422) [#423](https://github.com/srobroek/harness-plugins/issues/423) [#412](https://github.com/srobroek/harness-plugins/issues/412) [#424](https://github.com/srobroek/harness-plugins/issues/424) [#421](https://github.com/srobroek/harness-plugins/issues/421) [#462](https://github.com/srobroek/harness-plugins/issues/462)

## trunk-dev [2.1.3](https://github.com/srobroek/harness-plugins/compare/trunk-dev--v2.1.2...trunk-dev--v2.1.3) (2026-12-08)

## trunk-dev [2.1.2](https://github.com/srobroek/harness-plugins/compare/trunk-dev--v2.1.1...trunk-dev--v2.1.2) (2026-12-05)

### Bug Fixes

* **trunk-dev:** audit fixes for skip-CI advice and flag cleanup ([#352](https://github.com/srobroek/harness-plugins/issues/352)) ([ae010b0](https://github.com/srobroek/harness-plugins/commit/ae010b0cc6f830eb2b3025c6fb74fdb1523ccc20))

## trunk-dev [2.1.1](https://github.com/srobroek/harness-plugins/compare/trunk-dev--v2.1.0...trunk-dev--v2.1.1) (2026-12-05)

### Bug Fixes

* **lib:** settle a subprocess whose pipe a descendant holds, and verify cut-off mutations ([#342](https://github.com/srobroek/harness-plugins/issues/342)) ([8fd6bd8](https://github.com/srobroek/harness-plugins/commit/8fd6bd8df1c19fab2618a0965c620093aa1444c6))

## trunk-dev [2.1.0](https://github.com/srobroek/harness-plugins/compare/trunk-dev--v2.0.2...trunk-dev--v2.1.0) (2026-12-05)

### Features

* **beads:** fold the beads skills into one beads-guide skill ([#306](https://github.com/srobroek/harness-plugins/issues/306)) ([dac13cb](https://github.com/srobroek/harness-plugins/commit/dac13cb58841044c37e63d22aa40a1b7cdc70f54))

## trunk-dev [2.0.2](https://github.com/srobroek/harness-plugins/compare/trunk-dev--v2.0.1...trunk-dev--v2.0.2) (2026-12-04)

### Bug Fixes

* retire beads, worktrunk, trunk-dev and chezmoi gates (guidance only) ([#294](https://github.com/srobroek/harness-plugins/issues/294)) ([19eab97](https://github.com/srobroek/harness-plugins/commit/19eab97fee1e3eb8719838e4ba2a9a8d87c3ea9e))

## trunk-dev [2.0.1](https://github.com/srobroek/harness-plugins/compare/trunk-dev--v2.0.0...trunk-dev--v2.0.1) (2026-12-04)

## trunk-dev [2.0.0](https://github.com/srobroek/harness-plugins/compare/trunk-dev--v1.1.0...trunk-dev--v2.0.0) (2026-12-04)

### ⚠ BREAKING CHANGES

* **beads:** @srobroek/pi-safety no longer ships child-gates or
child-gates-plan.js. Install @srobroek/pi-child-gates for them.

* chore: update bun.lock for the child-gates workspace

### Bug Fixes

* **beads:** escaped quotes and cd prefix in gates; child-gates as its own package ([21cb2eb](https://github.com/srobroek/harness-plugins/commit/21cb2eb1917d4473e5c250155962e6b9a7441c13))

## trunk-dev [1.1.0](https://github.com/srobroek/harness-plugins/compare/trunk-dev--v1.0.1...trunk-dev--v1.1.0) (2026-12-02)

### Features

* **beads:** add beads-hygiene ledger audit skill and ledger-auditor agents ([611b67a](https://github.com/srobroek/harness-plugins/commit/611b67a0a6e02ec7a1917170843feb946766a4a7))

## trunk-dev [1.0.1](https://github.com/srobroek/harness-plugins/compare/trunk-dev--v1.0.0...trunk-dev--v1.0.1) (2026-11-29)

### Bug Fixes

* ship trunk-dev and worktrunk to OMP, bound the provisioning hook, fail the Claude agent guard closed ([0411610](https://github.com/srobroek/harness-plugins/commit/041161067223ab93ba3ce802d60ef4c64e91b0e0)), closes [#170](https://github.com/srobroek/harness-plugins/issues/170)

## trunk-dev [1.0.0](https://github.com/srobroek/harness-plugins/compare/trunk-dev--v0.12.3...trunk-dev--v1.0.0) (2026-11-25)

### ⚠ BREAKING CHANGES

* **trunk-dev:** pi reads the trunk-dev key of `<agentDir>/settings.json`; `<agentDir>/trunk-dev.json` is no longer read. Move its object under the key.

### Features

* **trunk-dev:** read settings from pi settings.json ([0083540](https://github.com/srobroek/harness-plugins/commit/00835407340a74f24a3dc1de40451d3e0b72a7cc))

## trunk-dev [0.12.3](https://github.com/srobroek/harness-plugins/compare/trunk-dev--v0.12.2...trunk-dev--v0.12.3) (2026-11-24)

## trunk-dev [0.12.2](https://github.com/srobroek/harness-plugins/compare/trunk-dev--v0.12.1...trunk-dev--v0.12.2) (2026-11-24)

### Bug Fixes

* **trunk-dev:** read git wrappers from the gitWrappers option ([c1ace8c](https://github.com/srobroek/harness-plugins/commit/c1ace8c28b005c2188a2f3ac1e504da1901be707))

## trunk-dev [0.12.1](https://github.com/srobroek/harness-plugins/compare/trunk-dev--v0.12.0...trunk-dev--v0.12.1) (2026-11-23)

### Bug Fixes

* **whats-new:** grant MCP tools to the whats-new research agent ([8ae7fe0](https://github.com/srobroek/harness-plugins/commit/8ae7fe05c65e2df2f53ebf944c8f9bd5b7625cf9))

## trunk-dev [0.12.0](https://github.com/srobroek/harness-plugins/compare/trunk-dev--v0.11.0...trunk-dev--v0.12.0) (2026-11-23)

### Features

* **trunk-dev:** enforce commit and push gates and merge advisories on pi ([a96175c](https://github.com/srobroek/harness-plugins/commit/a96175c53d82b6ff71a8c9b2f55c43426983f639))

## trunk-dev [0.11.0](https://github.com/srobroek/harness-plugins/compare/trunk-dev--v0.10.0...trunk-dev--v0.11.0) (2026-11-23)

### Features

* **trunk-dev:** add pi skip-CI advisory extension ([da93feb](https://github.com/srobroek/harness-plugins/commit/da93febd06b1e44e864f369eff8414d78d0e3a6b))

### Bug Fixes

* make every plugin agent's OMP form correct ([96b7bfe](https://github.com/srobroek/harness-plugins/commit/96b7bfea3c35017b34a28f59e81fb059f6c68a24))

## trunk-dev [0.10.0](https://github.com/srobroek/harness-plugins/compare/trunk-dev--v0.9.0...trunk-dev--v0.10.0) (2026-11-22)

### Features

* **delivery:** ship the orchestrator agent ([#121](https://github.com/srobroek/harness-plugins/issues/121)) ([53f33c0](https://github.com/srobroek/harness-plugins/commit/53f33c016315732220a7c87066267931ee87f514))

# Changelog

## [0.9.0](https://github.com/srobroek/opencode-plugins/compare/trunk-dev--v0.8.1...trunk-dev--v0.9.0) (2026-11-20)


### Features

* plugin scan fixes, wider agent access and the plugin-audit plugin ([9c71525](https://github.com/srobroek/opencode-plugins/commit/9c7152559776aaf80cfed9626d78bafdd845fa9a))


### Bug Fixes

* **beads:** give every subagent shell its actor with a fixed prefix ([#254](https://github.com/srobroek/opencode-plugins/issues/254)) ([a7dfc74](https://github.com/srobroek/opencode-plugins/commit/a7dfc7477645f4ec0f04bdd74c8dfcd73a74b757))


### Refactors

* **lib:** one MCP tool grant table for the tools option ([f8cc1d8](https://github.com/srobroek/opencode-plugins/commit/f8cc1d817d62b211b712d1889200f7c91f049c89))

## [0.8.1](https://github.com/srobroek/opencode-plugins/compare/trunk-dev--v0.8.0...trunk-dev--v0.8.1) (2026-11-19)


### Bug Fixes

* **trunk-dev:** send the session reminder to top-level sessions only ([eb77776](https://github.com/srobroek/opencode-plugins/commit/eb77776d52ef348efc4ee44e0d50e161e44250e5))

## [0.8.0](https://github.com/srobroek/opencode-plugins/compare/trunk-dev--v0.7.0...trunk-dev--v0.8.0) (2026-11-19)


### Features

* **project:** REUSE guidance for scaffold, code policy and release setup ([c09cf94](https://github.com/srobroek/opencode-plugins/commit/c09cf9454847afa1f73791511f937daef8df93ca))


### Bug Fixes

* **beads:** decide the actor gate on the parsed command, not re-joined argv ([#187](https://github.com/srobroek/opencode-plugins/issues/187)) ([9eaabde](https://github.com/srobroek/opencode-plugins/commit/9eaabde95f1dd57d0a650a8c6435455c004e28d2))


### Documentation

* **delivery:** add a repository CI and landing standard for parallel agents ([c47d0ef](https://github.com/srobroek/opencode-plugins/commit/c47d0ef303865da47122e79dccff73b5dbf8a36f))

## [0.7.0](https://github.com/srobroek/opencode-plugins/compare/trunk-dev--v0.6.0...trunk-dev--v0.7.0) (2026-11-12)


### Features

* **quality:** OpenFeature flags with a flags.yaml, SSM or AppConfig provider; code and storage guidance ([20baffa](https://github.com/srobroek/opencode-plugins/commit/20baffae842836d814f1f5c3e2cd410c5bde0dd4))
* **trunk-dev:** Flag: none with a reason is valid for a feat with nothing to switch off ([f311c5f](https://github.com/srobroek/opencode-plugins/commit/f311c5fa0c72ed58165f926a987b9fcd9c29e08b))

## [0.6.0](https://github.com/srobroek/opencode-plugins/compare/trunk-dev--v0.5.0...trunk-dev--v0.6.0) (2026-11-12)


### Features

* **safety:** refuse direct 1Password reads and literal secrets in commands, pointing to fnox ([#131](https://github.com/srobroek/opencode-plugins/issues/131)) ([36cd391](https://github.com/srobroek/opencode-plugins/commit/36cd3912e954c1078b808802b069d7010d8f319f))

## [0.5.0](https://github.com/srobroek/opencode-plugins/compare/trunk-dev--v0.4.0...trunk-dev--v0.5.0) (2026-11-11)


### Features

* **quality:** require quality-code-design only for new behavior, refactors, hard bugs and reviews ([#125](https://github.com/srobroek/opencode-plugins/issues/125)) ([774d73f](https://github.com/srobroek/opencode-plugins/commit/774d73f64e9966cdd1bbad40c13f152d17f2c61d))

## [0.4.0](https://github.com/srobroek/opencode-plugins/compare/trunk-dev--v0.3.0...trunk-dev--v0.4.0) (2026-11-11)


### Features

* **agent-efficiency:** add lead routing, a foreground sleep guard and subagent scratch reminders ([#122](https://github.com/srobroek/opencode-plugins/issues/122)) ([34bdb2d](https://github.com/srobroek/opencode-plugins/commit/34bdb2d512109065956f88397bd2dc8e6e99ecd3))

## [0.3.0](https://github.com/srobroek/opencode-plugins/compare/trunk-dev--v0.2.1...trunk-dev--v0.3.0) (2026-10-30)


### Features

* **trunk-dev:** add once-per-session stale branch reminders ([5d7b40c](https://github.com/srobroek/opencode-plugins/commit/5d7b40cd8a3a3bf96298535a58d21c5c3ea3c2c9))

## [0.2.1](https://github.com/srobroek/opencode-plugins/compare/trunk-dev--v0.2.0...trunk-dev--v0.2.1) (2026-10-27)


### Performance

* **trunk-dev:** trigger the router on landing on main and feature flags ([efb0947](https://github.com/srobroek/opencode-plugins/commit/efb0947f2b8d7394a8fb770f5323fd39e1881405))

## [0.2.0](https://github.com/srobroek/opencode-plugins/compare/trunk-dev--v0.1.0...trunk-dev--v0.2.0) (2026-10-27)


### Features

* **agent-efficiency:** run bash tool calls as the built-in shell tool ([bdca7d7](https://github.com/srobroek/opencode-plugins/commit/bdca7d779c47d9cd2cdc6db8d8a8d5f78a3ba8cc))
* **lib:** honour metadata opencode/autoinvoke in shipped SKILL.md files ([881e7df](https://github.com/srobroek/opencode-plugins/commit/881e7df220095d0155b07437e733fdb795d9279b))
* **trunk-dev:** port commit gate, skip-CI and MR advisories, flag-cleanup bead and skills to V2 ([00d6d26](https://github.com/srobroek/opencode-plugins/commit/00d6d26a61b8b2d0c41e736326ec363d3b15122e))


### Performance

* shorten skill descriptions and hide pure reference skills from the listing ([51841bd](https://github.com/srobroek/opencode-plugins/commit/51841bd68ae7fe809711430fe3430b75b63e81c0))
* **trunk-dev:** route the three trunk-dev skills through one trunk-dev-guide listing entry ([afe0134](https://github.com/srobroek/opencode-plugins/commit/afe01344094070ab097f84b4b0c9ec0c42741165))
