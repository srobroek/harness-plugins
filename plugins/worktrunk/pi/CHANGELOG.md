## worktrunk [1.0.6](https://github.com/srobroek/harness-plugins/compare/worktrunk--v1.0.5...worktrunk--v1.0.6) (2026-12-10)

### Bug Fixes

* restore standalone pi-subagents support and drop Kiro Crew routes ([#477](https://github.com/srobroek/harness-plugins/issues/477)) ([33119e2](https://github.com/srobroek/harness-plugins/commit/33119e24b981fd3b9cc4cef51457b5d18568cc94)), references [#453](https://github.com/srobroek/harness-plugins/issues/453) [#454](https://github.com/srobroek/harness-plugins/issues/454) [414-#418](https://github.com/414-/issues/418) [#425](https://github.com/srobroek/harness-plugins/issues/425) [#434](https://github.com/srobroek/harness-plugins/issues/434) [#435](https://github.com/srobroek/harness-plugins/issues/435) [437-#446](https://github.com/437-/issues/446) [#450](https://github.com/srobroek/harness-plugins/issues/450) [#456](https://github.com/srobroek/harness-plugins/issues/456) [#459](https://github.com/srobroek/harness-plugins/issues/459) [#417](https://github.com/srobroek/harness-plugins/issues/417) [#422](https://github.com/srobroek/harness-plugins/issues/422) [#423](https://github.com/srobroek/harness-plugins/issues/423) [#412](https://github.com/srobroek/harness-plugins/issues/412) [#424](https://github.com/srobroek/harness-plugins/issues/424) [#421](https://github.com/srobroek/harness-plugins/issues/421) [#462](https://github.com/srobroek/harness-plugins/issues/462)

## worktrunk [1.0.5](https://github.com/srobroek/harness-plugins/compare/worktrunk--v1.0.4...worktrunk--v1.0.5) (2026-12-08)

## worktrunk [1.0.4](https://github.com/srobroek/harness-plugins/compare/worktrunk--v1.0.3...worktrunk--v1.0.4) (2026-12-06)

### Bug Fixes

* **worktrunk:** preflight parity for U+0085 and reversed bracket ranges ([43b6dc7](https://github.com/srobroek/harness-plugins/commit/43b6dc723e27a9deaf0da73dea3c4268b28c0ac6))

## worktrunk [1.0.3](https://github.com/srobroek/harness-plugins/compare/worktrunk--v1.0.2...worktrunk--v1.0.3) (2026-12-06)

### Bug Fixes

* **worktrunk:** preflight audit fixes ([4437cf9](https://github.com/srobroek/harness-plugins/commit/4437cf953baf2f1416da94ac4cefaadf42820bda))

## worktrunk [1.0.2](https://github.com/srobroek/harness-plugins/compare/worktrunk--v1.0.1...worktrunk--v1.0.2) (2026-12-05)

### Bug Fixes

* **lib:** settle a subprocess whose pipe a descendant holds, and verify cut-off mutations ([#342](https://github.com/srobroek/harness-plugins/issues/342)) ([8fd6bd8](https://github.com/srobroek/harness-plugins/commit/8fd6bd8df1c19fab2618a0965c620093aa1444c6))

## worktrunk [1.0.1](https://github.com/srobroek/harness-plugins/compare/worktrunk--v1.0.0...worktrunk--v1.0.1) (2026-12-04)

### Bug Fixes

* retire beads, worktrunk, trunk-dev and chezmoi gates (guidance only) ([#294](https://github.com/srobroek/harness-plugins/issues/294)) ([19eab97](https://github.com/srobroek/harness-plugins/commit/19eab97fee1e3eb8719838e4ba2a9a8d87c3ea9e))

## worktrunk [1.0.0](https://github.com/srobroek/harness-plugins/compare/worktrunk--v0.8.0...worktrunk--v1.0.0) (2026-12-04)

### ⚠ BREAKING CHANGES

* **beads:** @srobroek/pi-safety no longer ships child-gates or
child-gates-plan.js. Install @srobroek/pi-child-gates for them.

* chore: update bun.lock for the child-gates workspace

### Bug Fixes

* **beads:** escaped quotes and cd prefix in gates; child-gates as its own package ([21cb2eb](https://github.com/srobroek/harness-plugins/commit/21cb2eb1917d4473e5c250155962e6b9a7441c13))

## worktrunk [0.8.0](https://github.com/srobroek/harness-plugins/compare/worktrunk--v0.7.4...worktrunk--v0.8.0) (2026-12-02)

### Features

* **beads:** add beads-hygiene ledger audit skill and ledger-auditor agents ([611b67a](https://github.com/srobroek/harness-plugins/commit/611b67a0a6e02ec7a1917170843feb946766a4a7))

## worktrunk [0.7.4](https://github.com/srobroek/harness-plugins/compare/worktrunk--v0.7.3...worktrunk--v0.7.4) (2026-11-29)

### Bug Fixes

* ship trunk-dev and worktrunk to OMP, bound the provisioning hook, fail the Claude agent guard closed ([0411610](https://github.com/srobroek/harness-plugins/commit/041161067223ab93ba3ce802d60ef4c64e91b0e0)), closes [#170](https://github.com/srobroek/harness-plugins/issues/170)

## worktrunk [0.7.3](https://github.com/srobroek/harness-plugins/compare/worktrunk--v0.7.2...worktrunk--v0.7.3) (2026-11-25)

### Bug Fixes

* **worktrunk:** refuse a merge after a leading cd the gate cannot read ([d3b36fe](https://github.com/srobroek/harness-plugins/commit/d3b36fe5e15a7dacfd7481074c10739adfddb6f2))

## worktrunk [0.7.2](https://github.com/srobroek/harness-plugins/compare/worktrunk--v0.7.1...worktrunk--v0.7.2) (2026-11-24)

## worktrunk [0.7.1](https://github.com/srobroek/harness-plugins/compare/worktrunk--v0.7.0...worktrunk--v0.7.1) (2026-11-23)

### Bug Fixes

* **whats-new:** grant MCP tools to the whats-new research agent ([8ae7fe0](https://github.com/srobroek/harness-plugins/commit/8ae7fe05c65e2df2f53ebf944c8f9bd5b7625cf9))

## worktrunk [0.7.0](https://github.com/srobroek/harness-plugins/compare/worktrunk--v0.6.1...worktrunk--v0.7.0) (2026-11-23)

### Features

* **trunk-dev:** enforce commit and push gates and merge advisories on pi ([a96175c](https://github.com/srobroek/harness-plugins/commit/a96175c53d82b6ff71a8c9b2f55c43426983f639))
* **worktrunk:** add pi merge gate, wt switch timeout and preflight tool ([5b5ef87](https://github.com/srobroek/harness-plugins/commit/5b5ef87b10fe4108d3b75ea4d2c0d0fef690c2ff))

## worktrunk [0.6.1](https://github.com/srobroek/harness-plugins/compare/worktrunk--v0.6.0...worktrunk--v0.6.1) (2026-11-23)

### Bug Fixes

* make every plugin agent's OMP form correct ([96b7bfe](https://github.com/srobroek/harness-plugins/commit/96b7bfea3c35017b34a28f59e81fb059f6c68a24))

## worktrunk [0.6.0](https://github.com/srobroek/harness-plugins/compare/worktrunk--v0.5.1...worktrunk--v0.6.0) (2026-11-22)

### Features

* **delivery:** ship the orchestrator agent ([#121](https://github.com/srobroek/harness-plugins/issues/121)) ([53f33c0](https://github.com/srobroek/harness-plugins/commit/53f33c016315732220a7c87066267931ee87f514))

## worktrunk [0.5.1](https://github.com/srobroek/harness-plugins/compare/worktrunk--v0.5.0...worktrunk--v0.5.1) (2026-11-22)

### Bug Fixes

* **subagent-worktree:** drop inherited command-scope git config before pinning ([87b5a17](https://github.com/srobroek/harness-plugins/commit/87b5a1797a290420239d374ebcda92aa6685b35d)), closes [#96](https://github.com/srobroek/harness-plugins/issues/96)
* **subagent-worktree:** drop inherited repository selectors from the hardened git env ([60c5723](https://github.com/srobroek/harness-plugins/commit/60c572351ff7a6f3e6b7c748e71eca45f2820196)), closes [#96](https://github.com/srobroek/harness-plugins/issues/96)
* **subagent-worktree:** refuse every git transport in the hardened env ([c1c5888](https://github.com/srobroek/harness-plugins/commit/c1c58887cb92012932a9f58c69616f51af5ca983)), closes [#79](https://github.com/srobroek/harness-plugins/issues/79) [#79](https://github.com/srobroek/harness-plugins/issues/79)
* **worktrunk:** harden the git env and skip project hooks ([5adff10](https://github.com/srobroek/harness-plugins/commit/5adff10b20abf498a702b767ec61448c15f86858))

# Changelog

## [0.5.0](https://github.com/srobroek/opencode-plugins/compare/worktrunk--v0.4.2...worktrunk--v0.5.0) (2026-11-20)


### Features

* plugin scan fixes, wider agent access and the plugin-audit plugin ([9c71525](https://github.com/srobroek/opencode-plugins/commit/9c7152559776aaf80cfed9626d78bafdd845fa9a))


### Refactors

* **lib:** one MCP tool grant table for the tools option ([f8cc1d8](https://github.com/srobroek/opencode-plugins/commit/f8cc1d817d62b211b712d1889200f7c91f049c89))

## [0.4.2](https://github.com/srobroek/opencode-plugins/compare/worktrunk--v0.4.1...worktrunk--v0.4.2) (2026-11-19)


### Bug Fixes

* **beads:** decide the actor gate on the parsed command, not re-joined argv ([#187](https://github.com/srobroek/opencode-plugins/issues/187)) ([9eaabde](https://github.com/srobroek/opencode-plugins/commit/9eaabde95f1dd57d0a650a8c6435455c004e28d2))

## [0.4.1](https://github.com/srobroek/opencode-plugins/compare/worktrunk--v0.4.0...worktrunk--v0.4.1) (2026-11-16)


### Documentation

* **skills:** add a per-skill references/pitfalls.md standard and a check ([#178](https://github.com/srobroek/opencode-plugins/issues/178)) ([ff2489a](https://github.com/srobroek/opencode-plugins/commit/ff2489af6aab145e3a5e6be8462d390b43395ae7))

## [0.4.0](https://github.com/srobroek/opencode-plugins/compare/worktrunk--v0.3.0...worktrunk--v0.4.0) (2026-11-12)


### Features

* **safety:** refuse direct 1Password reads and literal secrets in commands, pointing to fnox ([#131](https://github.com/srobroek/opencode-plugins/issues/131)) ([36cd391](https://github.com/srobroek/opencode-plugins/commit/36cd3912e954c1078b808802b069d7010d8f319f))

## [0.3.0](https://github.com/srobroek/opencode-plugins/compare/worktrunk--v0.2.0...worktrunk--v0.3.0) (2026-11-11)


### Features

* **agent-efficiency:** add lead routing, a foreground sleep guard and subagent scratch reminders ([#122](https://github.com/srobroek/opencode-plugins/issues/122)) ([34bdb2d](https://github.com/srobroek/opencode-plugins/commit/34bdb2d512109065956f88397bd2dc8e6e99ecd3))

## [0.2.0](https://github.com/srobroek/opencode-plugins/compare/worktrunk--v0.1.0...worktrunk--v0.2.0) (2026-10-27)


### Features

* **agent-efficiency:** run bash tool calls as the built-in shell tool ([bdca7d7](https://github.com/srobroek/opencode-plugins/commit/bdca7d779c47d9cd2cdc6db8d8a8d5f78a3ba8cc))
* generate Claude Code and Codex marketplaces ([59ae2a2](https://github.com/srobroek/opencode-plugins/commit/59ae2a2775ec41c30b57570f84ce7f7052a49f7f))
* **lib:** add dependency detection, skill registration and fake skill/assert domains ([9a7b6e3](https://github.com/srobroek/opencode-plugins/commit/9a7b6e3b6f89bd2230361797c74a07df00197944))
* **lib:** register shipped agent files and content-only plugins ([df7fa53](https://github.com/srobroek/opencode-plugins/commit/df7fa53ac93f0327a1735fcf1e5c6017d0216754))
* **worktrunk:** add wt worktree strategy, merge-policy gate and skills ([3428fc8](https://github.com/srobroek/opencode-plugins/commit/3428fc87b4929da3122eee1e7bbf25de43239767))


### Bug Fixes

* **lib:** accept numeric signal codes from @types/bun 1.4.4 ([a3d2e42](https://github.com/srobroek/opencode-plugins/commit/a3d2e4225211d1a288fa3fed561e1c9d8e696284))
* **worktrunk:** guard wt and git runs against lost exit events ([1767bf8](https://github.com/srobroek/opencode-plugins/commit/1767bf80ae4e99fbe22cdc8725166c36a20753ca))


### Performance

* shorten skill descriptions and hide pure reference skills from the listing ([51841bd](https://github.com/srobroek/opencode-plugins/commit/51841bd68ae7fe809711430fe3430b75b63e81c0))
