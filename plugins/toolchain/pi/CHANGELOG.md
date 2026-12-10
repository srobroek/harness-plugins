## toolchain [0.15.0](https://github.com/srobroek/harness-plugins/compare/toolchain--v0.14.0...toolchain--v0.15.0) (2026-12-10)

### Features

* **parley:** restore the parley plugin and autopilot companion ([#476](https://github.com/srobroek/harness-plugins/issues/476)) ([4edec97](https://github.com/srobroek/harness-plugins/commit/4edec97c9d8260bf8c28cfa1a532b0a323b6136a))

## toolchain [0.14.0](https://github.com/srobroek/harness-plugins/compare/toolchain--v0.13.2...toolchain--v0.14.0) (2026-12-06)

### Features

* **toolchain:** document the first npm publish, npm trust and publish errors ([007eca2](https://github.com/srobroek/harness-plugins/commit/007eca2b6350ac273883c436e51a26c9ac9ca345))

## toolchain [0.13.2](https://github.com/srobroek/harness-plugins/compare/toolchain--v0.13.1...toolchain--v0.13.2) (2026-12-06)

### Bug Fixes

* **toolchain:** point toolchain-asset-ownership to agentic-authoring on Claude Code and pi ([#390](https://github.com/srobroek/harness-plugins/issues/390)) ([07b6c36](https://github.com/srobroek/harness-plugins/commit/07b6c36964478ca1241289bea62211e04f305b0a)), closes [#378](https://github.com/srobroek/harness-plugins/issues/378)

## toolchain [0.13.1](https://github.com/srobroek/harness-plugins/compare/toolchain--v0.13.0...toolchain--v0.13.1) (2026-12-05)

### Bug Fixes

* **toolchain:** coexistence-worktree uses the built-in wt step prune forms ([#366](https://github.com/srobroek/harness-plugins/issues/366)) ([02b9cb1](https://github.com/srobroek/harness-plugins/commit/02b9cb10a6280f1abb53047a60710e2691f68923))

## toolchain [0.13.0](https://github.com/srobroek/harness-plugins/compare/toolchain--v0.12.0...toolchain--v0.13.0) (2026-12-02)

### Features

* **beads:** add beads-hygiene ledger audit skill and ledger-auditor agents ([611b67a](https://github.com/srobroek/harness-plugins/commit/611b67a0a6e02ec7a1917170843feb946766a4a7))

## toolchain [0.12.0](https://github.com/srobroek/harness-plugins/compare/toolchain--v0.11.1...toolchain--v0.12.0) (2026-11-29)

### Features

* **beads:** beads-feature formula and epic-feature-task hierarchy ([d88484a](https://github.com/srobroek/harness-plugins/commit/d88484a3f9296b7faaa7cdb63e725a5c70ad1bf8)), closes [GH#852](https://github.com/srobroek/GH/issues/852) [gastownhall/beads#5754](https://github.com/gastownhall/beads/issues/5754)

## toolchain [0.11.1](https://github.com/srobroek/harness-plugins/compare/toolchain--v0.11.0...toolchain--v0.11.1) (2026-11-25)

### Bug Fixes

* **toolchain:** ship the full languages and lang-libraries skills to OMP ([#197](https://github.com/srobroek/harness-plugins/issues/197)) ([bbba5da](https://github.com/srobroek/harness-plugins/commit/bbba5da0cc894c6870bedfffd7842615fa9e310e)), closes [#181](https://github.com/srobroek/harness-plugins/issues/181)

## toolchain [0.11.0](https://github.com/srobroek/harness-plugins/compare/toolchain--v0.10.4...toolchain--v0.11.0) (2026-11-25)

### Features

* **toolchain:** add TypeSpec contract routes, gates and version rows ([0973b38](https://github.com/srobroek/harness-plugins/commit/0973b388368cccc1dd0b3593e158444c07877dad))
* **toolchain:** rescore TypeSpec routes on 29 fixtures, add required CI gates and validation tools ([520e8a7](https://github.com/srobroek/harness-plugins/commit/520e8a7354ceb964061905b1cbee2e188e76d2d0))

### Bug Fixes

* **project:** emit openapi.yaml at the scaffold root; gate 4 adds the status-key and jsonSchemaDialect checks; label the cached Redocly timing ([1e3d9bc](https://github.com/srobroek/harness-plugins/commit/1e3d9bc2c4382dfa2f6a97271867beb846927f89))
* **toolchain:** add Contract tooling pin table, split HTTP and schema-only gates ([b64fad1](https://github.com/srobroek/harness-plugins/commit/b64fad1a1846fe5e4872c94b6f1b9b1bdf4896a6))
* **toolchain:** keep the published OpenAPI path stable on the 3.1 fallback, scope the same-version pin, show a usable buf breaking input, and add the measured linter comparison ([ecc83cc](https://github.com/srobroek/harness-plugins/commit/ecc83cc8a507abd99316294654f20404f0d2e1f6))
* **toolchain:** make Redocly the OpenAPI lint default, set openapi-versions 3.1.0, require the sealed-property check, scope gate 9 and point shared-tools at the pin table ([4de22ab](https://github.com/srobroek/harness-plugins/commit/4de22abbc0bc74133865ec530f3de83a9561ecd1))
* **toolchain:** recognise TypeSpec's emitted seal, publish OpenAPI 3.2.0, ship the full API skill to OMP and adopt the framework-adapter pattern ([818f193](https://github.com/srobroek/harness-plugins/commit/818f193ecb67974fed549502705b6f5663708797))
* **toolchain:** scope the gate 4 status-key check to operation Responses Objects and skip x-* extensions ([1ad1da3](https://github.com/srobroek/harness-plugins/commit/1ad1da3caf88a3f76a6ba47d801d1c6464c17d79))

## toolchain [0.10.4](https://github.com/srobroek/harness-plugins/compare/toolchain--v0.10.3...toolchain--v0.10.4) (2026-11-24)

## toolchain [0.10.3](https://github.com/srobroek/harness-plugins/compare/toolchain--v0.10.2...toolchain--v0.10.3) (2026-11-24)

### Bug Fixes

* **tools:** restore portable MCP defaults ([f4c4930](https://github.com/srobroek/harness-plugins/commit/f4c4930b68477b6c050cc3e0a6ed62b6b8f8d402))

## toolchain [0.10.2](https://github.com/srobroek/harness-plugins/compare/toolchain--v0.10.1...toolchain--v0.10.2) (2026-11-24)

## toolchain [0.10.1](https://github.com/srobroek/harness-plugins/compare/toolchain--v0.10.0...toolchain--v0.10.1) (2026-11-23)

### Bug Fixes

* **whats-new:** grant MCP tools to the whats-new research agent ([8ae7fe0](https://github.com/srobroek/harness-plugins/commit/8ae7fe05c65e2df2f53ebf944c8f9bd5b7625cf9))

## toolchain [0.10.0](https://github.com/srobroek/harness-plugins/compare/toolchain--v0.9.1...toolchain--v0.10.0) (2026-11-23)

### Features

* **project:** port content plugins to Pi ([5b0d32a](https://github.com/srobroek/harness-plugins/commit/5b0d32abbe2faf67934ca1d8e3b53f9eca0cee01))

## toolchain [0.9.1](https://github.com/srobroek/harness-plugins/compare/toolchain--v0.9.0...toolchain--v0.9.1) (2026-11-23)

### Bug Fixes

* make every plugin agent's OMP form correct ([96b7bfe](https://github.com/srobroek/harness-plugins/commit/96b7bfea3c35017b34a28f59e81fb059f6c68a24))

## toolchain [0.9.0](https://github.com/srobroek/harness-plugins/compare/toolchain--v0.8.0...toolchain--v0.9.0) (2026-11-23)

### Features

* ship seven skills plugins to OMP ([6658a5f](https://github.com/srobroek/harness-plugins/commit/6658a5fe470ab0f1eea0e41803af29b98e7e3a27))

## toolchain [0.8.0](https://github.com/srobroek/harness-plugins/compare/toolchain--v0.7.2...toolchain--v0.8.0) (2026-11-22)

### Features

* **delivery:** ship the orchestrator agent ([#121](https://github.com/srobroek/harness-plugins/issues/121)) ([53f33c0](https://github.com/srobroek/harness-plugins/commit/53f33c016315732220a7c87066267931ee87f514))

## toolchain [0.7.2](https://github.com/srobroek/harness-plugins/compare/toolchain--v0.7.1...toolchain--v0.7.2) (2026-11-21)

### Bug Fixes

* **code-challenge:** close dogfood friction in skill, schema and validation ([043a8b3](https://github.com/srobroek/harness-plugins/commit/043a8b39057ec8fca54d09adebb0532c2154e330))

## toolchain [0.7.1](https://github.com/srobroek/harness-plugins/compare/toolchain--v0.7.0...toolchain--v0.7.1) (2026-11-21)

# Changelog

## [0.7.0](https://github.com/srobroek/opencode-plugins/compare/toolchain--v0.6.0...toolchain--v0.7.0) (2026-11-20)


### Features

* **agents:** follow lang skills and the repo engineering doc, report departures ([#267](https://github.com/srobroek/opencode-plugins/issues/267)) ([2c15755](https://github.com/srobroek/opencode-plugins/commit/2c15755d62faed398c8f3ce4747a61d1c92ff00c))
* plugin scan fixes, wider agent access and the plugin-audit plugin ([9c71525](https://github.com/srobroek/opencode-plugins/commit/9c7152559776aaf80cfed9626d78bafdd845fa9a))
* **plugin-audit:** add plugin_audit_scan tool and plugin-audit skill ([d400433](https://github.com/srobroek/opencode-plugins/commit/d4004330e9a922d8e832b6f3266502141eaea4a3))


### Refactors

* **lib:** one MCP tool grant table for the tools option ([f8cc1d8](https://github.com/srobroek/opencode-plugins/commit/f8cc1d817d62b211b712d1889200f7c91f049c89))

## [0.6.0](https://github.com/srobroek/opencode-plugins/compare/toolchain--v0.5.0...toolchain--v0.6.0) (2026-11-19)


### Features

* **modes:** debug, refactor and concept agents ([6369b8a](https://github.com/srobroek/opencode-plugins/commit/6369b8ae6c4ca35c664f094b60c28d356cc13298))
* **project:** REUSE guidance for scaffold, code policy and release setup ([c09cf94](https://github.com/srobroek/opencode-plugins/commit/c09cf9454847afa1f73791511f937daef8df93ca))
* **safety:** secret_store tool stores a generated or command-issued secret without a shell ([d84a1d2](https://github.com/srobroek/opencode-plugins/commit/d84a1d22b0ff6e72f327fb185c512b2296a80a1e))
* **toolchain:** prescriptive testing and quality concerns for every language ([2cbcb66](https://github.com/srobroek/opencode-plugins/commit/2cbcb66c2e4589eccf2553d324d83680744cd6d7))


### Documentation

* **delivery:** add a repository CI and landing standard for parallel agents ([c47d0ef](https://github.com/srobroek/opencode-plugins/commit/c47d0ef303865da47122e79dccff73b5dbf8a36f))
* **delivery:** squash with PR_TITLE and COMMIT_MESSAGES on every GitHub repository ([451ac16](https://github.com/srobroek/opencode-plugins/commit/451ac16fcaf1bfc32aa9824a06101c77a1e77ac3))

## [0.5.0](https://github.com/srobroek/opencode-plugins/compare/toolchain--v0.4.0...toolchain--v0.5.0) (2026-11-13)


### Features

* **agents:** a tools option that lets read-only and coding agents call allowed MCP tools ([70558c3](https://github.com/srobroek/opencode-plugins/commit/70558c30dc450faec7e6012cdb0f678f1ecd7f01))

## [0.4.0](https://github.com/srobroek/opencode-plugins/compare/toolchain--v0.3.1...toolchain--v0.4.0) (2026-11-12)


### Features

* **quality:** OpenFeature flags with a flags.yaml, SSM or AppConfig provider; code and storage guidance ([20baffa](https://github.com/srobroek/opencode-plugins/commit/20baffae842836d814f1f5c3e2cd410c5bde0dd4))
* **quality:** research-first engineering standards and per-language library standards for every coding agent ([09e8d46](https://github.com/srobroek/opencode-plugins/commit/09e8d461bb2b7654788a588ef6932929ff564d28))
* **toolchain:** compare Connect, gRPC and OpenAPI, and use Connect for RPC beside Hono for HTTP ([d62b5c7](https://github.com/srobroek/opencode-plugins/commit/d62b5c79f355c687a9d53333c64cc583dcabfea8))

## [0.3.1](https://github.com/srobroek/opencode-plugins/compare/toolchain--v0.3.0...toolchain--v0.3.1) (2026-10-27)


### Bug Fixes

* **lib:** keep a shipped agent hidden when the host prefills hidden: false ([6156c94](https://github.com/srobroek/opencode-plugins/commit/6156c946f8a5265ff5498bb4062a9d822bbd0555))


### Performance

* **toolchain:** name package managers, linters and test runners in the router description ([275c35a](https://github.com/srobroek/opencode-plugins/commit/275c35aab2dd5be6f3cbdc520d0a59229e61b612))

## [0.3.0](https://github.com/srobroek/opencode-plugins/compare/toolchain--v0.2.0...toolchain--v0.3.0) (2026-10-27)


### Features

* **toolchain:** ci-github-actions skill behind toolchain-guide ([bc401c1](https://github.com/srobroek/opencode-plugins/commit/bc401c1ffbae2db4ae074bb2111065ea0829f773))

## [0.2.0](https://github.com/srobroek/opencode-plugins/compare/toolchain--v0.1.0...toolchain--v0.2.0) (2026-10-27)


### Features

* **lib:** carry steps and the model-role header from shipped agent files ([7538ab1](https://github.com/srobroek/opencode-plugins/commit/7538ab1a05b3071564defb2ab11ce356245c3890))
* **lib:** honour metadata opencode/autoinvoke in shipped SKILL.md files ([881e7df](https://github.com/srobroek/opencode-plugins/commit/881e7df220095d0155b07437e733fdb795d9279b))
* **lib:** shared review core composed into agents at build time ([d79c79b](https://github.com/srobroek/opencode-plugins/commit/d79c79b48ba09d5770c7586799f856237f3b00af))
* **toolchain:** add toolchain rules as skills ([44dbf31](https://github.com/srobroek/opencode-plugins/commit/44dbf314721153ec1fc91f90620bbdfa6f3f3383))


### Performance

* shorten skill descriptions and hide pure reference skills from the listing ([51841bd](https://github.com/srobroek/opencode-plugins/commit/51841bd68ae7fe809711430fe3430b75b63e81c0))
* **toolchain:** route the toolchain-* and ops-* skills through one toolchain-guide listing entry ([7f48f11](https://github.com/srobroek/opencode-plugins/commit/7f48f11cf9efd27aeb05fef407877e1fc94207bb))
