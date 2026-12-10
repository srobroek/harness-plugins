## project [2.5.1](https://github.com/srobroek/harness-plugins/compare/project--v2.5.0...project--v2.5.1) (2026-12-10)

### Bug Fixes

* restore standalone pi-subagents support and drop Kiro Crew routes ([#477](https://github.com/srobroek/harness-plugins/issues/477)) ([33119e2](https://github.com/srobroek/harness-plugins/commit/33119e24b981fd3b9cc4cef51457b5d18568cc94)), references [#453](https://github.com/srobroek/harness-plugins/issues/453) [#454](https://github.com/srobroek/harness-plugins/issues/454) [414-#418](https://github.com/414-/issues/418) [#425](https://github.com/srobroek/harness-plugins/issues/425) [#434](https://github.com/srobroek/harness-plugins/issues/434) [#435](https://github.com/srobroek/harness-plugins/issues/435) [437-#446](https://github.com/437-/issues/446) [#450](https://github.com/srobroek/harness-plugins/issues/450) [#456](https://github.com/srobroek/harness-plugins/issues/456) [#459](https://github.com/srobroek/harness-plugins/issues/459) [#417](https://github.com/srobroek/harness-plugins/issues/417) [#422](https://github.com/srobroek/harness-plugins/issues/422) [#423](https://github.com/srobroek/harness-plugins/issues/423) [#412](https://github.com/srobroek/harness-plugins/issues/412) [#424](https://github.com/srobroek/harness-plugins/issues/424) [#421](https://github.com/srobroek/harness-plugins/issues/421) [#462](https://github.com/srobroek/harness-plugins/issues/462)

## project [2.5.0](https://github.com/srobroek/harness-plugins/compare/project--v2.4.1...project--v2.5.0) (2026-12-10)

### Features

* **parley:** restore the parley plugin and autopilot companion ([#476](https://github.com/srobroek/harness-plugins/issues/476)) ([4edec97](https://github.com/srobroek/harness-plugins/commit/4edec97c9d8260bf8c28cfa1a532b0a323b6136a))

## project [2.4.1](https://github.com/srobroek/harness-plugins/compare/project--v2.4.0...project--v2.4.1) (2026-12-08)

## project [2.4.0](https://github.com/srobroek/harness-plugins/compare/project--v2.3.0...project--v2.4.0) (2026-12-08)

### Features

* **shell-audit:** log pi bash calls to Kiro Crew's audit.log ([e4f1ce3](https://github.com/srobroek/harness-plugins/commit/e4f1ce3b20cb7893c43419e8d26d114c0ba7a1e7))

## project [2.3.0](https://github.com/srobroek/harness-plugins/compare/project--v2.2.0...project--v2.3.0) (2026-12-07)

### Features

* **beads:** new ledgers turn on the events journal ([#404](https://github.com/srobroek/harness-plugins/issues/404)) ([7e61eaa](https://github.com/srobroek/harness-plugins/commit/7e61eaaf51b194af218996ee50554788853c22f0))

## project [2.2.0](https://github.com/srobroek/harness-plugins/compare/project--v2.1.0...project--v2.2.0) (2026-12-06)

### Features

* **authoring:** agentic-authoring skill, authoring_lint tool and auto-lint ([#378](https://github.com/srobroek/harness-plugins/issues/378)) ([e116f34](https://github.com/srobroek/harness-plugins/commit/e116f3416c8cb8b0c88c811967ce37ecffaa6b55))

## project [2.1.0](https://github.com/srobroek/harness-plugins/compare/project--v2.0.2...project--v2.1.0) (2026-12-05)

### Features

* **beads:** fold the beads skills into one beads-guide skill ([#306](https://github.com/srobroek/harness-plugins/issues/306)) ([dac13cb](https://github.com/srobroek/harness-plugins/commit/dac13cb58841044c37e63d22aa40a1b7cdc70f54))

### Bug Fixes

* **safety:** retire the safety gates and make child-gate drift advisory ([#293](https://github.com/srobroek/harness-plugins/issues/293)) ([40cc654](https://github.com/srobroek/harness-plugins/commit/40cc65407c87adade0a3687de2fb4a7ff177cb00))

## project [2.0.2](https://github.com/srobroek/harness-plugins/compare/project--v2.0.1...project--v2.0.2) (2026-12-04)

### Bug Fixes

* retire beads, worktrunk, trunk-dev and chezmoi gates (guidance only) ([#294](https://github.com/srobroek/harness-plugins/issues/294)) ([19eab97](https://github.com/srobroek/harness-plugins/commit/19eab97fee1e3eb8719838e4ba2a9a8d87c3ea9e))

## project [2.0.1](https://github.com/srobroek/harness-plugins/compare/project--v2.0.0...project--v2.0.1) (2026-12-04)

### Bug Fixes

* **ratchet:** close the engine review findings ([20ed4b3](https://github.com/srobroek/harness-plugins/commit/20ed4b394b4ba5b0593762c7710c2766d295fb64))

## project [2.0.0](https://github.com/srobroek/harness-plugins/compare/project--v1.5.1...project--v2.0.0) (2026-12-04)

### ⚠ BREAKING CHANGES

* **beads:** @srobroek/pi-safety no longer ships child-gates or
child-gates-plan.js. Install @srobroek/pi-child-gates for them.

* chore: update bun.lock for the child-gates workspace

### Bug Fixes

* **beads:** escaped quotes and cd prefix in gates; child-gates as its own package ([21cb2eb](https://github.com/srobroek/harness-plugins/commit/21cb2eb1917d4473e5c250155962e6b9a7441c13))

## project [1.5.1](https://github.com/srobroek/harness-plugins/compare/project--v1.5.0...project--v1.5.1) (2026-12-03)

### Bug Fixes

* **kit:** bump @srobroek/harness-kit to 1.11.1 (prereq probe timeout) ([206f2c4](https://github.com/srobroek/harness-plugins/commit/206f2c4c6c0dee08d9f06977db78f778b2fd1bf6))

## project [1.5.0](https://github.com/srobroek/harness-plugins/compare/project--v1.4.0...project--v1.5.0) (2026-12-03)

### Features

* **offload:** run leaf agents on Herdr saved machines ([6810092](https://github.com/srobroek/harness-plugins/commit/6810092829fc715d000d4dbca064f3fd13e2446d))
* **remote-workers:** rename the offload plugin to remote-workers ([96c5948](https://github.com/srobroek/harness-plugins/commit/96c5948985d797de427c23fb5b4071a2dce10063))

## project [1.4.0](https://github.com/srobroek/harness-plugins/compare/project--v1.3.0...project--v1.4.0) (2026-12-02)

### Features

* **beads:** add beads-hygiene ledger audit skill and ledger-auditor agents ([611b67a](https://github.com/srobroek/harness-plugins/commit/611b67a0a6e02ec7a1917170843feb946766a4a7))

## project [1.3.0](https://github.com/srobroek/harness-plugins/compare/project--v1.2.0...project--v1.3.0) (2026-12-01)

### Features

* **herdr-core:** open pi-subagents inspectors in an hc side terminal ([e50c08f](https://github.com/srobroek/harness-plugins/commit/e50c08f78cfe0ae87d394bb4d397d15e22d14e69))

## project [1.2.0](https://github.com/srobroek/harness-plugins/compare/project--v1.1.0...project--v1.2.0) (2026-11-30)

### Features

* **business-rules:** add the business-rules plugin ([e88e8ac](https://github.com/srobroek/harness-plugins/commit/e88e8aced560ebb0f6cf781d8f7083c20dee7142))

## project [1.1.0](https://github.com/srobroek/harness-plugins/compare/project--v1.0.3...project--v1.1.0) (2026-11-29)

### Features

* **beads:** beads-feature formula and epic-feature-task hierarchy ([d88484a](https://github.com/srobroek/harness-plugins/commit/d88484a3f9296b7faaa7cdb63e725a5c70ad1bf8)), closes [GH#852](https://github.com/srobroek/GH/issues/852) [gastownhall/beads#5754](https://github.com/gastownhall/beads/issues/5754)

## project [1.0.3](https://github.com/srobroek/harness-plugins/compare/project--v1.0.2...project--v1.0.3) (2026-11-26)

## project [1.0.2](https://github.com/srobroek/harness-plugins/compare/project--v1.0.1...project--v1.0.2) (2026-11-25)

### Bug Fixes

* **project:** emit openapi.yaml at the scaffold root; gate 4 adds the status-key and jsonSchemaDialect checks; label the cached Redocly timing ([1e3d9bc](https://github.com/srobroek/harness-plugins/commit/1e3d9bc2c4382dfa2f6a97271867beb846927f89))
* **project:** scaffold OpenAPI from TypeSpec with Redocly lint and the severity file; oRPC is a runtime adapter ([75b9314](https://github.com/srobroek/harness-plugins/commit/75b93141e3a457ac35f38acd96559b55280ca497))
* **toolchain:** keep the published OpenAPI path stable on the 3.1 fallback, scope the same-version pin, show a usable buf breaking input, and add the measured linter comparison ([ecc83cc](https://github.com/srobroek/harness-plugins/commit/ecc83cc8a507abd99316294654f20404f0d2e1f6))
* **toolchain:** recognise TypeSpec's emitted seal, publish OpenAPI 3.2.0, ship the full API skill to OMP and adopt the framework-adapter pattern ([818f193](https://github.com/srobroek/harness-plugins/commit/818f193ecb67974fed549502705b6f5663708797))

## project [1.0.1](https://github.com/srobroek/harness-plugins/compare/project--v1.0.0...project--v1.0.1) (2026-11-25)

## project [1.0.0](https://github.com/srobroek/harness-plugins/compare/project--v0.12.5...project--v1.0.0) (2026-11-25)

### ⚠ BREAKING CHANGES

* **debate:** the to-questionnaire skill is removed on every harness.

### Features

* **debate:** drop the to-questionnaire skill ([d45393b](https://github.com/srobroek/harness-plugins/commit/d45393b93645a4d8e059c77c9544cf244ac2513c))

## project [0.12.5](https://github.com/srobroek/harness-plugins/compare/project--v0.12.4...project--v0.12.5) (2026-11-24)

## project [0.12.4](https://github.com/srobroek/harness-plugins/compare/project--v0.12.3...project--v0.12.4) (2026-11-24)

### Bug Fixes

* **tools:** restore portable MCP defaults ([f4c4930](https://github.com/srobroek/harness-plugins/commit/f4c4930b68477b6c050cc3e0a6ed62b6b8f8d402))

## project [0.12.3](https://github.com/srobroek/harness-plugins/compare/project--v0.12.2...project--v0.12.3) (2026-11-24)

### Bug Fixes

* **beads:** make project plugin signal opt in ([e31958d](https://github.com/srobroek/harness-plugins/commit/e31958dd50cad74c832b01da3380626065a26cbc))
* **project:** make scaffold guidance portable ([c1660ff](https://github.com/srobroek/harness-plugins/commit/c1660ffa83a1d59713b8f7460296c341101c496c))
* **project:** refresh scaffold references ([c9deb29](https://github.com/srobroek/harness-plugins/commit/c9deb29ddfc6e35421cd2d135cc4153a253bb452))
* **project:** regenerate portable scaffold guidance ([7bad1b3](https://github.com/srobroek/harness-plugins/commit/7bad1b37fedaad57753a28f165f8c040fc0d0125))

## project [0.12.2](https://github.com/srobroek/harness-plugins/compare/project--v0.12.1...project--v0.12.2) (2026-11-24)

## project [0.12.1](https://github.com/srobroek/harness-plugins/compare/project--v0.12.0...project--v0.12.1) (2026-11-23)

### Bug Fixes

* **whats-new:** grant MCP tools to the whats-new research agent ([8ae7fe0](https://github.com/srobroek/harness-plugins/commit/8ae7fe05c65e2df2f53ebf944c8f9bd5b7625cf9))

## project [0.12.0](https://github.com/srobroek/harness-plugins/compare/project--v0.11.1...project--v0.12.0) (2026-11-23)

### Features

* **project:** port content plugins to Pi ([5b0d32a](https://github.com/srobroek/harness-plugins/commit/5b0d32abbe2faf67934ca1d8e3b53f9eca0cee01))

## project [0.11.1](https://github.com/srobroek/harness-plugins/compare/project--v0.11.0...project--v0.11.1) (2026-11-23)

### Bug Fixes

* make every plugin agent's OMP form correct ([96b7bfe](https://github.com/srobroek/harness-plugins/commit/96b7bfea3c35017b34a28f59e81fb059f6c68a24))

## project [0.11.0](https://github.com/srobroek/harness-plugins/compare/project--v0.10.0...project--v0.11.0) (2026-11-23)

### Features

* ship seven skills plugins to OMP ([6658a5f](https://github.com/srobroek/harness-plugins/commit/6658a5fe470ab0f1eea0e41803af29b98e7e3a27))

## project [0.10.0](https://github.com/srobroek/harness-plugins/compare/project--v0.9.1...project--v0.10.0) (2026-11-22)

### Features

* **delivery:** ship the orchestrator agent ([#121](https://github.com/srobroek/harness-plugins/issues/121)) ([53f33c0](https://github.com/srobroek/harness-plugins/commit/53f33c016315732220a7c87066267931ee87f514))

## project [0.9.1](https://github.com/srobroek/harness-plugins/compare/project--v0.9.0...project--v0.9.1) (2026-11-21)

### Bug Fixes

* **code-challenge:** close dogfood friction in skill, schema and validation ([043a8b3](https://github.com/srobroek/harness-plugins/commit/043a8b39057ec8fca54d09adebb0532c2154e330))

## project [0.9.0](https://github.com/srobroek/harness-plugins/compare/project--v0.8.0...project--v0.9.0) (2026-11-21)

### Features

* **code-challenge:** add the code-challenge plugin ([#30](https://github.com/srobroek/harness-plugins/issues/30)) ([82baa11](https://github.com/srobroek/harness-plugins/commit/82baa116b647fc293a17318e11cf132ff9c39151))

# Changelog

## [0.8.0](https://github.com/srobroek/opencode-plugins/compare/project--v0.7.0...project--v0.8.0) (2026-11-20)


### Features

* **agents:** follow lang skills and the repo engineering doc, report departures ([#267](https://github.com/srobroek/opencode-plugins/issues/267)) ([2c15755](https://github.com/srobroek/opencode-plugins/commit/2c15755d62faed398c8f3ce4747a61d1c92ff00c))
* plugin scan fixes, wider agent access and the plugin-audit plugin ([9c71525](https://github.com/srobroek/opencode-plugins/commit/9c7152559776aaf80cfed9626d78bafdd845fa9a))
* **plugin-audit:** add plugin_audit_scan tool and plugin-audit skill ([d400433](https://github.com/srobroek/opencode-plugins/commit/d4004330e9a922d8e832b6f3266502141eaea4a3))


### Refactors

* **lib:** one MCP tool grant table for the tools option ([f8cc1d8](https://github.com/srobroek/opencode-plugins/commit/f8cc1d817d62b211b712d1889200f7c91f049c89))

## [0.7.0](https://github.com/srobroek/opencode-plugins/compare/project--v0.6.0...project--v0.7.0) (2026-11-19)


### Features

* **modes:** debug, refactor and concept agents ([6369b8a](https://github.com/srobroek/opencode-plugins/commit/6369b8ae6c4ca35c664f094b60c28d356cc13298))
* **project:** require explicit formatter config in project-scaffold ([f1b9a06](https://github.com/srobroek/opencode-plugins/commit/f1b9a0612b2435739c4b3dc9fd344deae2204ce5))
* **project:** REUSE guidance for scaffold, code policy and release setup ([c09cf94](https://github.com/srobroek/opencode-plugins/commit/c09cf9454847afa1f73791511f937daef8df93ca))
* **safety:** secret_store tool stores a generated or command-issued secret without a shell ([d84a1d2](https://github.com/srobroek/opencode-plugins/commit/d84a1d22b0ff6e72f327fb185c512b2296a80a1e))
* **toolchain:** prescriptive testing and quality concerns for every language ([2cbcb66](https://github.com/srobroek/opencode-plugins/commit/2cbcb66c2e4589eccf2553d324d83680744cd6d7))


### Documentation

* **delivery:** add a repository CI and landing standard for parallel agents ([c47d0ef](https://github.com/srobroek/opencode-plugins/commit/c47d0ef303865da47122e79dccff73b5dbf8a36f))
* **delivery:** squash with PR_TITLE and COMMIT_MESSAGES on every GitHub repository ([451ac16](https://github.com/srobroek/opencode-plugins/commit/451ac16fcaf1bfc32aa9824a06101c77a1e77ac3))

## [0.6.0](https://github.com/srobroek/opencode-plugins/compare/project--v0.5.0...project--v0.6.0) (2026-11-13)


### Features

* **agents:** a tools option that lets read-only and coding agents call allowed MCP tools ([70558c3](https://github.com/srobroek/opencode-plugins/commit/70558c30dc450faec7e6012cdb0f678f1ecd7f01))

## [0.5.0](https://github.com/srobroek/opencode-plugins/compare/project--v0.4.0...project--v0.5.0) (2026-11-12)


### ⚠ BREAKING CHANGES

* the srobroek.goal plugin is gone. Remove github:srobroek/opencode-plugins#main::path:plugins/goal from the plugins list. /goal comes from OpenCode itself. The plugin's /loop command has no built-in replacement.

### Features

* **quality:** research-first engineering standards and per-language library standards for every coding agent ([09e8d46](https://github.com/srobroek/opencode-plugins/commit/09e8d461bb2b7654788a588ef6932929ff564d28))


### Refactors

* drop the goal plugin now that OpenCode ships /goal ([dee39af](https://github.com/srobroek/opencode-plugins/commit/dee39afc5f8cdc37f6602ecdb88324f962a3a769))

## [0.4.0](https://github.com/srobroek/opencode-plugins/compare/project--v0.3.3...project--v0.4.0) (2026-11-12)


### Features

* **project:** let agents store generated and tool-issued secrets themselves in project-secrets ([#130](https://github.com/srobroek/opencode-plugins/issues/130)) ([ceec8c0](https://github.com/srobroek/opencode-plugins/commit/ceec8c0c52a2d15c38c5b8094371888bc3363fa6))
* **project:** restructure project-secrets into a router with per-task fnox references ([#128](https://github.com/srobroek/opencode-plugins/issues/128)) ([8645784](https://github.com/srobroek/opencode-plugins/commit/8645784a7bba4ca45971c815da3903835426d13f))

## [0.3.3](https://github.com/srobroek/opencode-plugins/compare/project--v0.3.2...project--v0.3.3) (2026-11-05)


### Bug Fixes

* **project:** document fixer hooks in the scaffold just check convention ([#112](https://github.com/srobroek/opencode-plugins/issues/112)) ([a417bdc](https://github.com/srobroek/opencode-plugins/commit/a417bdcce2fae1fd66503bbea17f2be73bfe72a3))

## [0.3.2](https://github.com/srobroek/opencode-plugins/compare/project--v0.3.1...project--v0.3.2) (2026-11-05)


### Bug Fixes

* **project:** match project-secrets to live 1Password lookups through the fnox daemon ([#109](https://github.com/srobroek/opencode-plugins/issues/109)) ([759b836](https://github.com/srobroek/opencode-plugins/commit/759b836c50021b67c64aa81a3ae37789382d9783))

## [0.3.1](https://github.com/srobroek/opencode-plugins/compare/project--v0.3.0...project--v0.3.1) (2026-11-05)


### Bug Fixes

* **project:** describe the host fnox providers as they are now ([#107](https://github.com/srobroek/opencode-plugins/issues/107)) ([25df1c6](https://github.com/srobroek/opencode-plugins/commit/25df1c6e02194e4c1eb095deaf9922595cdb900d))

## [0.3.0](https://github.com/srobroek/opencode-plugins/compare/project--v0.2.1...project--v0.3.0) (2026-11-05)


### Features

* **project:** add /new-project with project-scaffold and project-secrets skills ([#105](https://github.com/srobroek/opencode-plugins/issues/105)) ([1c96349](https://github.com/srobroek/opencode-plugins/commit/1c96349220473d0fbc25c8cf2b0ad2c5e052dba4))

## [0.2.1](https://github.com/srobroek/opencode-plugins/compare/project--v0.2.0...project--v0.2.1) (2026-10-27)


### Bug Fixes

* **lib:** keep a shipped agent hidden when the host prefills hidden: false ([6156c94](https://github.com/srobroek/opencode-plugins/commit/6156c946f8a5265ff5498bb4062a9d822bbd0555))

## [0.2.0](https://github.com/srobroek/opencode-plugins/compare/project--v0.1.0...project--v0.2.0) (2026-10-27)


### Features

* **lib:** carry steps and the model-role header from shipped agent files ([7538ab1](https://github.com/srobroek/opencode-plugins/commit/7538ab1a05b3071564defb2ab11ce356245c3890))
* **lib:** honour metadata opencode/autoinvoke in shipped SKILL.md files ([881e7df](https://github.com/srobroek/opencode-plugins/commit/881e7df220095d0155b07437e733fdb795d9279b))
* **lib:** shared review core composed into agents at build time ([d79c79b](https://github.com/srobroek/opencode-plugins/commit/d79c79b48ba09d5770c7586799f856237f3b00af))
* **project:** add license-picker skill ([1b84d3a](https://github.com/srobroek/opencode-plugins/commit/1b84d3aaa9768416bf7709fa5e16abf20c8108d0))


### Performance

* shorten skill descriptions and hide pure reference skills from the listing ([51841bd](https://github.com/srobroek/opencode-plugins/commit/51841bd68ae7fe809711430fe3430b75b63e81c0))
