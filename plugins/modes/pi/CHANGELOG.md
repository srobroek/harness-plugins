## modes [2.4.1](https://github.com/srobroek/harness-plugins/compare/modes--v2.4.0...modes--v2.4.1) (2026-12-10)

### Bug Fixes

* restore standalone pi-subagents support and drop Kiro Crew routes ([#477](https://github.com/srobroek/harness-plugins/issues/477)) ([33119e2](https://github.com/srobroek/harness-plugins/commit/33119e24b981fd3b9cc4cef51457b5d18568cc94)), references [#453](https://github.com/srobroek/harness-plugins/issues/453) [#454](https://github.com/srobroek/harness-plugins/issues/454) [414-#418](https://github.com/414-/issues/418) [#425](https://github.com/srobroek/harness-plugins/issues/425) [#434](https://github.com/srobroek/harness-plugins/issues/434) [#435](https://github.com/srobroek/harness-plugins/issues/435) [437-#446](https://github.com/437-/issues/446) [#450](https://github.com/srobroek/harness-plugins/issues/450) [#456](https://github.com/srobroek/harness-plugins/issues/456) [#459](https://github.com/srobroek/harness-plugins/issues/459) [#417](https://github.com/srobroek/harness-plugins/issues/417) [#422](https://github.com/srobroek/harness-plugins/issues/422) [#423](https://github.com/srobroek/harness-plugins/issues/423) [#412](https://github.com/srobroek/harness-plugins/issues/412) [#424](https://github.com/srobroek/harness-plugins/issues/424) [#421](https://github.com/srobroek/harness-plugins/issues/421) [#462](https://github.com/srobroek/harness-plugins/issues/462)

## modes [2.4.0](https://github.com/srobroek/harness-plugins/compare/modes--v2.3.1...modes--v2.4.0) (2026-12-10)

### Features

* **parley:** restore the parley plugin and autopilot companion ([#476](https://github.com/srobroek/harness-plugins/issues/476)) ([4edec97](https://github.com/srobroek/harness-plugins/commit/4edec97c9d8260bf8c28cfa1a532b0a323b6136a))

## modes [2.3.1](https://github.com/srobroek/harness-plugins/compare/modes--v2.3.0...modes--v2.3.1) (2026-12-08)

### Bug Fixes

* name Kiro Crew tools for context7, ask_question and browser ([f068560](https://github.com/srobroek/harness-plugins/commit/f068560fb742b6e81423285b8fc09c3e7cb6a3f1))

## modes [2.3.0](https://github.com/srobroek/harness-plugins/compare/modes--v2.2.0...modes--v2.3.0) (2026-12-07)

### Features

* **ratchet,modes:** tools for hosts without slash commands ([#413](https://github.com/srobroek/harness-plugins/issues/413)) ([64c4c76](https://github.com/srobroek/harness-plugins/commit/64c4c76ca9ad9633b5d058b5a3618c037f7e3b2b))

## modes [2.2.0](https://github.com/srobroek/harness-plugins/compare/modes--v2.1.0...modes--v2.2.0) (2026-12-06)

### Features

* **modes:** accept /mode modes from other pi packages ([ad0ab4b](https://github.com/srobroek/harness-plugins/commit/ad0ab4b35adba10cb99b70795ce636bfc6fb9df1))

## modes [2.1.0](https://github.com/srobroek/harness-plugins/compare/modes--v2.0.6...modes--v2.1.0) (2026-12-06)

### Features

* **modes:** cycle the pi modes with ctrl+alt+m ([cbbf019](https://github.com/srobroek/harness-plugins/commit/cbbf0198e15d6fd6928d672b1523cc297f26dc9d))

## modes [2.0.6](https://github.com/srobroek/harness-plugins/compare/modes--v2.0.5...modes--v2.0.6) (2026-12-05)

### Bug Fixes

* **modes:** repeating the current /mode keeps the pending reminder ([#368](https://github.com/srobroek/harness-plugins/issues/368)) ([952255d](https://github.com/srobroek/harness-plugins/commit/952255d6ea39254a09db5e3f8a64196775c52a47))

## modes [2.0.5](https://github.com/srobroek/harness-plugins/compare/modes--v2.0.4...modes--v2.0.5) (2026-12-05)

## modes [2.0.4](https://github.com/srobroek/harness-plugins/compare/modes--v2.0.3...modes--v2.0.4) (2026-12-05)

## modes [2.0.3](https://github.com/srobroek/harness-plugins/compare/modes--v2.0.2...modes--v2.0.3) (2026-12-05)

### Bug Fixes

* **modes:** count SKILL.pi.md-only skills as resolved in pi-agents check ([#314](https://github.com/srobroek/harness-plugins/issues/314)) ([90d4f51](https://github.com/srobroek/harness-plugins/commit/90d4f51105cac9c5ea4d3eca5be536961e492311))

## modes [2.0.2](https://github.com/srobroek/harness-plugins/compare/modes--v2.0.1...modes--v2.0.2) (2026-12-05)

### Bug Fixes

* **modes:** agent dependency audit fixes (dead refs, skills check, dgit prompt) ([#308](https://github.com/srobroek/harness-plugins/issues/308)) ([faa9b3b](https://github.com/srobroek/harness-plugins/commit/faa9b3b1dbc0a2c3f5a09312b0032c6e350a9a65))

## modes [2.0.1](https://github.com/srobroek/harness-plugins/compare/modes--v2.0.0...modes--v2.0.1) (2026-12-05)

### Bug Fixes

* **agents:** stop pinning tool allowlists on shipped children ([#290](https://github.com/srobroek/harness-plugins/issues/290)) ([750e46a](https://github.com/srobroek/harness-plugins/commit/750e46af91b6e3a5588d602de119711231c5e0c9))

## modes [2.0.0](https://github.com/srobroek/harness-plugins/compare/modes--v1.7.1...modes--v2.0.0) (2026-12-04)

### ⚠ BREAKING CHANGES

* **beads:** @srobroek/pi-safety no longer ships child-gates or
child-gates-plan.js. Install @srobroek/pi-child-gates for them.

* chore: update bun.lock for the child-gates workspace

### Bug Fixes

* **beads:** escaped quotes and cd prefix in gates; child-gates as its own package ([21cb2eb](https://github.com/srobroek/harness-plugins/commit/21cb2eb1917d4473e5c250155962e6b9a7441c13))

## modes [1.7.1](https://github.com/srobroek/harness-plugins/compare/modes--v1.7.0...modes--v1.7.1) (2026-12-03)

### Bug Fixes

* **kit:** bump @srobroek/harness-kit to 1.11.1 (prereq probe timeout) ([206f2c4](https://github.com/srobroek/harness-plugins/commit/206f2c4c6c0dee08d9f06977db78f778b2fd1bf6))

## modes [1.7.0](https://github.com/srobroek/harness-plugins/compare/modes--v1.6.0...modes--v1.7.0) (2026-12-02)

### Features

* **beads:** add beads-hygiene ledger audit skill and ledger-auditor agents ([611b67a](https://github.com/srobroek/harness-plugins/commit/611b67a0a6e02ec7a1917170843feb946766a4a7))

## modes [1.6.0](https://github.com/srobroek/harness-plugins/compare/modes--v1.5.1...modes--v1.6.0) (2026-12-01)

### Features

* **design:** ship the impeccable skill pack in every harness tree ([37a0957](https://github.com/srobroek/harness-plugins/commit/37a09574e0c3ac7b393b624715b97ef84e8849f2))

## modes [1.5.1](https://github.com/srobroek/harness-plugins/compare/modes--v1.5.0...modes--v1.5.1) (2026-11-30)

### Bug Fixes

* let nested pi subagents launch helpers that select context7 ([8a13764](https://github.com/srobroek/harness-plugins/commit/8a1376461423e24a8f7e10f7e8d470406d0b5cf0))

## modes [1.5.0](https://github.com/srobroek/harness-plugins/compare/modes--v1.4.1...modes--v1.5.0) (2026-11-29)

### Features

* **beads:** beads-feature formula and epic-feature-task hierarchy ([d88484a](https://github.com/srobroek/harness-plugins/commit/d88484a3f9296b7faaa7cdb63e725a5c70ad1bf8)), closes [GH#852](https://github.com/srobroek/GH/issues/852) [gastownhall/beads#5754](https://github.com/gastownhall/beads/issues/5754)

## modes [1.4.1](https://github.com/srobroek/harness-plugins/compare/modes--v1.4.0...modes--v1.4.1) (2026-11-25)

### Bug Fixes

* **modes:** name the mode agents, not /mode, in OMP's modes_status ([#199](https://github.com/srobroek/harness-plugins/issues/199)) ([54a292e](https://github.com/srobroek/harness-plugins/commit/54a292e717fe355cc37045f9e25e2853206a9981)), closes [#190](https://github.com/srobroek/harness-plugins/issues/190)

## modes [1.4.0](https://github.com/srobroek/harness-plugins/compare/modes--v1.3.2...modes--v1.4.0) (2026-11-25)

### Features

* **modes:** give the pi modes context-mode's index and search tools; /tree restores the user's tools ([b921181](https://github.com/srobroek/harness-plugins/commit/b9211811c54ccc018d71a2b8617f7423278bfe0b))
* **modes:** ship the modes agents, guard and /mode command for pi ([e3d1bd7](https://github.com/srobroek/harness-plugins/commit/e3d1bd7e2d511948ae268e379a45e96cd0df2797))

### Bug Fixes

* **modes:** accept only literal directories as pi bash's working directory ([7ad7892](https://github.com/srobroek/harness-plugins/commit/7ad789257dc21e8e951b4751ba3bb9c6123cb37b))
* **modes:** read builtin, eval, source and . as directory changes in the git guard ([b5f0cd1](https://github.com/srobroek/harness-plugins/commit/b5f0cd1eef3f0f34b19861636a13f134571a288d))

## modes [1.3.2](https://github.com/srobroek/harness-plugins/compare/modes--v1.3.1...modes--v1.3.2) (2026-11-24)

### Bug Fixes

* **tools:** restore portable MCP defaults ([f4c4930](https://github.com/srobroek/harness-plugins/commit/f4c4930b68477b6c050cc3e0a6ed62b6b8f8d402))

## modes [1.3.1](https://github.com/srobroek/harness-plugins/compare/modes--v1.3.0...modes--v1.3.1) (2026-11-23)

### Bug Fixes

* **whats-new:** grant MCP tools to the whats-new research agent ([8ae7fe0](https://github.com/srobroek/harness-plugins/commit/8ae7fe05c65e2df2f53ebf944c8f9bd5b7625cf9))

## modes [1.3.0](https://github.com/srobroek/harness-plugins/compare/modes--v1.2.1...modes--v1.3.0) (2026-11-23)

### Features

* **modes:** ship task agents to OMP ([3fd7ed2](https://github.com/srobroek/harness-plugins/commit/3fd7ed21c2eedf2046ef12a5d4e171257b57b0dc))

## modes [1.2.1](https://github.com/srobroek/harness-plugins/compare/modes--v1.2.0...modes--v1.2.1) (2026-11-23)

### Bug Fixes

* make every plugin agent's OMP form correct ([96b7bfe](https://github.com/srobroek/harness-plugins/commit/96b7bfea3c35017b34a28f59e81fb059f6c68a24))

## modes [1.2.0](https://github.com/srobroek/harness-plugins/compare/modes--v1.1.1...modes--v1.2.0) (2026-11-22)

### Features

* **delivery:** ship the orchestrator agent ([#121](https://github.com/srobroek/harness-plugins/issues/121)) ([53f33c0](https://github.com/srobroek/harness-plugins/commit/53f33c016315732220a7c87066267931ee87f514))

## modes [1.1.1](https://github.com/srobroek/harness-plugins/compare/modes--v1.1.0...modes--v1.1.1) (2026-11-21)

### Bug Fixes

* **code-challenge:** close dogfood friction in skill, schema and validation ([043a8b3](https://github.com/srobroek/harness-plugins/commit/043a8b39057ec8fca54d09adebb0532c2154e330))

# Changelog

## [1.1.0](https://github.com/srobroek/opencode-plugins/compare/modes--v1.0.0...modes--v1.1.0) (2026-11-20)


### Features

* **modes:** allow toolchain skills to debug and refactor ([265e2d4](https://github.com/srobroek/opencode-plugins/commit/265e2d4abb5ab1e693539a9c4ebab395f5f19ce5))
* plugin scan fixes, wider agent access and the plugin-audit plugin ([9c71525](https://github.com/srobroek/opencode-plugins/commit/9c7152559776aaf80cfed9626d78bafdd845fa9a))


### Refactors

* **lib:** one MCP tool grant table for the tools option ([f8cc1d8](https://github.com/srobroek/opencode-plugins/commit/f8cc1d817d62b211b712d1889200f7c91f049c89))


### Documentation

* **modes:** have debug point users at build, not hidden implementer-high ([14dda22](https://github.com/srobroek/opencode-plugins/commit/14dda229d30b0827b0ff3fb5a0545f22fd448bba))

## 1.0.0 (2026-11-19)


### Features

* **modes:** debug, refactor and concept agents ([6369b8a](https://github.com/srobroek/opencode-plugins/commit/6369b8ae6c4ca35c664f094b60c28d356cc13298))
