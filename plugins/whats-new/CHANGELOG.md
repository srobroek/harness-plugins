## whats-new [1.1.1](https://github.com/srobroek/harness-plugins/compare/whats-new--v1.1.0...whats-new--v1.1.1) (2026-12-10)

### Bug Fixes

* restore standalone pi-subagents support and drop Kiro Crew routes ([#477](https://github.com/srobroek/harness-plugins/issues/477)) ([33119e2](https://github.com/srobroek/harness-plugins/commit/33119e24b981fd3b9cc4cef51457b5d18568cc94)), references [#453](https://github.com/srobroek/harness-plugins/issues/453) [#454](https://github.com/srobroek/harness-plugins/issues/454) [414-#418](https://github.com/414-/issues/418) [#425](https://github.com/srobroek/harness-plugins/issues/425) [#434](https://github.com/srobroek/harness-plugins/issues/434) [#435](https://github.com/srobroek/harness-plugins/issues/435) [437-#446](https://github.com/437-/issues/446) [#450](https://github.com/srobroek/harness-plugins/issues/450) [#456](https://github.com/srobroek/harness-plugins/issues/456) [#459](https://github.com/srobroek/harness-plugins/issues/459) [#417](https://github.com/srobroek/harness-plugins/issues/417) [#422](https://github.com/srobroek/harness-plugins/issues/422) [#423](https://github.com/srobroek/harness-plugins/issues/423) [#412](https://github.com/srobroek/harness-plugins/issues/412) [#424](https://github.com/srobroek/harness-plugins/issues/424) [#421](https://github.com/srobroek/harness-plugins/issues/421) [#462](https://github.com/srobroek/harness-plugins/issues/462)

## whats-new [1.1.0](https://github.com/srobroek/harness-plugins/compare/whats-new--v1.0.4...whats-new--v1.1.0) (2026-12-10)

### Features

* **whats-new:** ship the pi and omp agent again ([05c7738](https://github.com/srobroek/harness-plugins/commit/05c7738f2024d5de701ee8a123bafa9ebb1e8a2a)), closes [#424](https://github.com/srobroek/harness-plugins/issues/424)

## whats-new [1.0.4](https://github.com/srobroek/harness-plugins/compare/whats-new--v1.0.3...whats-new--v1.0.4) (2026-12-09)

### Bug Fixes

* drop remote twins from the published agents, run whats-new in place, drop debug from the orchestrator ([#462](https://github.com/srobroek/harness-plugins/issues/462)) ([3593124](https://github.com/srobroek/harness-plugins/commit/35931249786d2f9f007332dcb28b40451b1124dc))

## whats-new [1.0.3](https://github.com/srobroek/harness-plugins/compare/whats-new--v1.0.2...whats-new--v1.0.3) (2026-12-08)

### Bug Fixes

* **ratchet,whats-new:** name spawn_run in the cap rule; whats-new caller saves the reply ([2188405](https://github.com/srobroek/harness-plugins/commit/218840565b9d7cbdec31846866d452d8652e85ee)), closes [#441](https://github.com/srobroek/harness-plugins/issues/441)

## whats-new [1.0.2](https://github.com/srobroek/harness-plugins/compare/whats-new--v1.0.1...whats-new--v1.0.2) (2026-12-07)

### Bug Fixes

* whats-new skill-keyed gate, ratchet blocks Crew children under max_usd ([0976b42](https://github.com/srobroek/harness-plugins/commit/0976b42d0fb3a2e007be1ddb7b179a578dac0733))

## whats-new [1.0.1](https://github.com/srobroek/harness-plugins/compare/whats-new--v1.0.0...whats-new--v1.0.1) (2026-12-05)

### Bug Fixes

* **agents:** stop pinning tool allowlists on shipped children ([#290](https://github.com/srobroek/harness-plugins/issues/290)) ([750e46a](https://github.com/srobroek/harness-plugins/commit/750e46af91b6e3a5588d602de119711231c5e0c9))

## whats-new [1.0.0](https://github.com/srobroek/harness-plugins/compare/whats-new--v0.5.5...whats-new--v1.0.0) (2026-12-04)

### ⚠ BREAKING CHANGES

* **beads:** @srobroek/pi-safety no longer ships child-gates or
child-gates-plan.js. Install @srobroek/pi-child-gates for them.

* chore: update bun.lock for the child-gates workspace

### Bug Fixes

* **beads:** escaped quotes and cd prefix in gates; child-gates as its own package ([21cb2eb](https://github.com/srobroek/harness-plugins/commit/21cb2eb1917d4473e5c250155962e6b9a7441c13))

## whats-new [0.5.5](https://github.com/srobroek/harness-plugins/compare/whats-new--v0.5.4...whats-new--v0.5.5) (2026-12-03)

### Bug Fixes

* **kit:** bump @srobroek/harness-kit to 1.11.1 (prereq probe timeout) ([206f2c4](https://github.com/srobroek/harness-plugins/commit/206f2c4c6c0dee08d9f06977db78f778b2fd1bf6))

## whats-new [0.5.4](https://github.com/srobroek/harness-plugins/compare/whats-new--v0.5.3...whats-new--v0.5.4) (2026-11-25)

### Bug Fixes

* **whats-new:** give the Pi agent the skills its prompt uses ([8c07eb2](https://github.com/srobroek/harness-plugins/commit/8c07eb2684280c9df020217f5ba9a09cee6985a7))

## whats-new [0.5.3](https://github.com/srobroek/harness-plugins/compare/whats-new--v0.5.2...whats-new--v0.5.3) (2026-11-25)

### Bug Fixes

* **whats-new:** declare the Pi whats-new agent read-only for acceptance ([d0fabbe](https://github.com/srobroek/harness-plugins/commit/d0fabbecc37f12af919021cef9be0cf108095387))
* **whats-new:** load pi-web-access for the Pi whats-new agent ([9ed4d60](https://github.com/srobroek/harness-plugins/commit/9ed4d607f643875c5f6d5248251a4044daacc1f0))

## whats-new [0.5.2](https://github.com/srobroek/harness-plugins/compare/whats-new--v0.5.1...whats-new--v0.5.2) (2026-11-24)

### Bug Fixes

* **agent-reviewer:** tell OMP agents that keep a shell it is unrestricted ([#173](https://github.com/srobroek/harness-plugins/issues/173)) ([1b8386d](https://github.com/srobroek/harness-plugins/commit/1b8386dbf43fa6cb5580d4dbc03e619476ba023c))

## whats-new [0.5.1](https://github.com/srobroek/harness-plugins/compare/whats-new--v0.5.0...whats-new--v0.5.1) (2026-11-24)

## whats-new [0.5.0](https://github.com/srobroek/harness-plugins/compare/whats-new--v0.4.0...whats-new--v0.5.0) (2026-11-23)

### Features

* **whats-new:** add pi research tools and report-only gate ([4771993](https://github.com/srobroek/harness-plugins/commit/4771993906dcc7d3a399d274db0bb1d399b54f57))

### Bug Fixes

* **whats-new:** align Pi agent with supported tools ([6f5aea7](https://github.com/srobroek/harness-plugins/commit/6f5aea7b24dd59764b5c1941efb3b7c9fa53e16f))

# Changelog

## [0.4.0](https://github.com/srobroek/opencode-plugins/compare/whats-new--v0.3.0...whats-new--v0.4.0) (2026-11-20)


### Features

* plugin scan fixes, wider agent access and the plugin-audit plugin ([9c71525](https://github.com/srobroek/opencode-plugins/commit/9c7152559776aaf80cfed9626d78bafdd845fa9a))

## [0.3.0](https://github.com/srobroek/opencode-plugins/compare/whats-new--v0.2.1...whats-new--v0.3.0) (2026-11-12)


### Features

* **safety:** refuse direct 1Password reads and literal secrets in commands, pointing to fnox ([#131](https://github.com/srobroek/opencode-plugins/issues/131)) ([36cd391](https://github.com/srobroek/opencode-plugins/commit/36cd3912e954c1078b808802b069d7010d8f319f))

## [0.2.1](https://github.com/srobroek/opencode-plugins/compare/whats-new--v0.2.0...whats-new--v0.2.1) (2026-10-27)


### Bug Fixes

* **whats-new:** register the agent as a subagent ([6437c3a](https://github.com/srobroek/opencode-plugins/commit/6437c3a7dc0f5ed489e4af601174c088f5579231))


### Documentation

* **whats-new:** point source-level version diffs at the repomix skill ([9c23230](https://github.com/srobroek/opencode-plugins/commit/9c2323002c25b91f85661a46785a1163eb07876e))

## [0.2.0](https://github.com/srobroek/opencode-plugins/compare/whats-new--v0.1.0...whats-new--v0.2.0) (2026-10-27)


### Features

* generate Claude Code and Codex marketplaces ([59ae2a2](https://github.com/srobroek/opencode-plugins/commit/59ae2a2775ec41c30b57570f84ce7f7052a49f7f))
* **lib:** honour metadata opencode/autoinvoke in shipped SKILL.md files ([881e7df](https://github.com/srobroek/opencode-plugins/commit/881e7df220095d0155b07437e733fdb795d9279b))
* **lib:** register shipped agent files and content-only plugins ([df7fa53](https://github.com/srobroek/opencode-plugins/commit/df7fa53ac93f0327a1735fcf1e5c6017d0216754))
* **whats-new:** port version_gap_scan and report-only mode as an agent ([678a057](https://github.com/srobroek/opencode-plugins/commit/678a057e06cf503ac05226089344fc306d0c3cc1))


### Performance

* lead every tool description with a first line under 120 characters ([74b65d9](https://github.com/srobroek/opencode-plugins/commit/74b65d9f446fcc535320b7c320ccaf8482d594df))
* shorten skill descriptions and hide pure reference skills from the listing ([51841bd](https://github.com/srobroek/opencode-plugins/commit/51841bd68ae7fe809711430fe3430b75b63e81c0))


### Documentation

* **whats-new:** name the shell eval builtin in plain words ([0a3c435](https://github.com/srobroek/opencode-plugins/commit/0a3c435b04bf1e9dd81e35829912bb2304abcace))
