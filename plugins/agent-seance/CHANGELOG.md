## agent-seance [1.0.4](https://github.com/srobroek/harness-plugins/compare/agent-seance--v1.0.3...agent-seance--v1.0.4) (2026-12-06)

### Bug Fixes

* **agent-seance:** search marker-free spans instead of a NUL sentinel ([749c1de](https://github.com/srobroek/harness-plugins/commit/749c1de09c4564b99ae2f5a104d0bfcc0ed97f46))

## agent-seance [1.0.3](https://github.com/srobroek/harness-plugins/compare/agent-seance--v1.0.2...agent-seance--v1.0.3) (2026-12-06)

### Bug Fixes

* **agent-seance:** match searches full turn content and max_chars bounds the whole output ([fa101ae](https://github.com/srobroek/harness-plugins/commit/fa101ae16a83c2119740baef13a03fce4eeec692))

## agent-seance [1.0.2](https://github.com/srobroek/harness-plugins/compare/agent-seance--v1.0.1...agent-seance--v1.0.2) (2026-12-06)

### Bug Fixes

* **session:** match the fine-grained github_pat_ token shape, not any identifier ([#388](https://github.com/srobroek/harness-plugins/issues/388)) ([e9decf6](https://github.com/srobroek/harness-plugins/commit/e9decf6abf026bafb18ac749483de2f0249ae4c8))

## agent-seance [1.0.1](https://github.com/srobroek/harness-plugins/compare/agent-seance--v1.0.0...agent-seance--v1.0.1) (2026-12-05)

### Bug Fixes

* **session:** redact ASIA temporary AWS keys and github_pat_ tokens ([#383](https://github.com/srobroek/harness-plugins/issues/383)) ([749e2a1](https://github.com/srobroek/harness-plugins/commit/749e2a1edc7fba1ae0abf2a81fca40877f7a1796))

## agent-seance [1.0.0](https://github.com/srobroek/harness-plugins/compare/agent-seance--v0.9.0...agent-seance--v1.0.0) (2026-12-04)

### ⚠ BREAKING CHANGES

* **beads:** @srobroek/pi-safety no longer ships child-gates or
child-gates-plan.js. Install @srobroek/pi-child-gates for them.

* chore: update bun.lock for the child-gates workspace

### Bug Fixes

* **beads:** escaped quotes and cd prefix in gates; child-gates as its own package ([21cb2eb](https://github.com/srobroek/harness-plugins/commit/21cb2eb1917d4473e5c250155962e6b9a7441c13))

## agent-seance [0.9.0](https://github.com/srobroek/harness-plugins/compare/agent-seance--v0.8.2...agent-seance--v0.9.0) (2026-12-02)

### Features

* **beads:** add beads-hygiene ledger audit skill and ledger-auditor agents ([611b67a](https://github.com/srobroek/harness-plugins/commit/611b67a0a6e02ec7a1917170843feb946766a4a7))

## agent-seance [0.8.2](https://github.com/srobroek/harness-plugins/compare/agent-seance--v0.8.1...agent-seance--v0.8.2) (2026-11-23)

### Bug Fixes

* **whats-new:** grant MCP tools to the whats-new research agent ([8ae7fe0](https://github.com/srobroek/harness-plugins/commit/8ae7fe05c65e2df2f53ebf944c8f9bd5b7625cf9))

## agent-seance [0.8.1](https://github.com/srobroek/harness-plugins/compare/agent-seance--v0.8.0...agent-seance--v0.8.1) (2026-11-23)

### Bug Fixes

* make every plugin agent's OMP form correct ([96b7bfe](https://github.com/srobroek/harness-plugins/commit/96b7bfea3c35017b34a28f59e81fb059f6c68a24))

## agent-seance [0.8.0](https://github.com/srobroek/harness-plugins/compare/agent-seance--v0.7.1...agent-seance--v0.8.0) (2026-11-22)

### Features

* **delivery:** ship the orchestrator agent ([#121](https://github.com/srobroek/harness-plugins/issues/121)) ([53f33c0](https://github.com/srobroek/harness-plugins/commit/53f33c016315732220a7c87066267931ee87f514))

## agent-seance [0.7.1](https://github.com/srobroek/harness-plugins/compare/agent-seance--v0.7.0...agent-seance--v0.7.1) (2026-11-21)

### Bug Fixes

* **code-challenge:** close dogfood friction in skill, schema and validation ([043a8b3](https://github.com/srobroek/harness-plugins/commit/043a8b39057ec8fca54d09adebb0532c2154e330))

## agent-seance [0.7.0](https://github.com/srobroek/harness-plugins/compare/agent-seance--v0.6.0...agent-seance--v0.7.0) (2026-11-21)

### Features

* **agent-seance:** read other projects' sessions without a prompt, allow a read-only shell ([f1c2874](https://github.com/srobroek/harness-plugins/commit/f1c28746d91e725ceead71f77db7ce4739b27ebe))

### Bug Fixes

* **agent-seance:** rebuild with the hardened read-only shell rules ([f205d5b](https://github.com/srobroek/harness-plugins/commit/f205d5b75c7ff9ee4d540a44f48a9d771ead607f))

# Changelog

## [0.6.0](https://github.com/srobroek/opencode-plugins/compare/agent-seance--v0.5.0...agent-seance--v0.6.0) (2026-11-20)


### Features

* plugin scan fixes, wider agent access and the plugin-audit plugin ([9c71525](https://github.com/srobroek/opencode-plugins/commit/9c7152559776aaf80cfed9626d78bafdd845fa9a))


### Refactors

* **lib:** one MCP tool grant table for the tools option ([f8cc1d8](https://github.com/srobroek/opencode-plugins/commit/f8cc1d817d62b211b712d1889200f7c91f049c89))

## [0.5.0](https://github.com/srobroek/opencode-plugins/compare/agent-seance--v0.4.0...agent-seance--v0.5.0) (2026-11-19)


### Features

* **modes:** debug, refactor and concept agents ([6369b8a](https://github.com/srobroek/opencode-plugins/commit/6369b8ae6c4ca35c664f094b60c28d356cc13298))

## [0.4.0](https://github.com/srobroek/opencode-plugins/compare/agent-seance--v0.3.0...agent-seance--v0.4.0) (2026-11-11)


### Features

* cap every shipped agent with a step limit ([#123](https://github.com/srobroek/opencode-plugins/issues/123)) ([7b3b60f](https://github.com/srobroek/opencode-plugins/commit/7b3b60f84ac4aabcf8d5d649042e26054f79b0f4))

## [0.3.0](https://github.com/srobroek/opencode-plugins/compare/agent-seance--v0.2.2...agent-seance--v0.3.0) (2026-11-03)


### Features

* **claude-compat:** load trusted Claude Code plugins per project ([#89](https://github.com/srobroek/opencode-plugins/issues/89)) ([5143689](https://github.com/srobroek/opencode-plugins/commit/5143689de3933c3fe8a266d94e0e1355dfb42229))

## [0.2.2](https://github.com/srobroek/opencode-plugins/compare/agent-seance--v0.2.1...agent-seance--v0.2.2) (2026-10-30)


### Refactors

* **lib:** share the beads formula installer and take runtime agent rules ([0efdd40](https://github.com/srobroek/opencode-plugins/commit/0efdd40d9b2a2f98118eda686792f0d60f537a81))

## [0.2.1](https://github.com/srobroek/opencode-plugins/compare/agent-seance--v0.2.0...agent-seance--v0.2.1) (2026-10-27)


### Bug Fixes

* **lib:** keep a shipped agent hidden when the host prefills hidden: false ([6156c94](https://github.com/srobroek/opencode-plugins/commit/6156c946f8a5265ff5498bb4062a9d822bbd0555))

## [0.2.0](https://github.com/srobroek/opencode-plugins/compare/agent-seance--v0.1.0...agent-seance--v0.2.0) (2026-10-27)


### Features

* **agent-mechanic:** mechanic subagent for mechanical edits ([8c02def](https://github.com/srobroek/opencode-plugins/commit/8c02def8db2cd5e451c8cb653e073166dfdeff80))
* **agent-seance:** seance subagent and seance_read tool ([4e952ed](https://github.com/srobroek/opencode-plugins/commit/4e952ed17a26fd8361113ef01dbd5c906ceca143))
* **lib:** shared review core composed into agents at build time ([d79c79b](https://github.com/srobroek/opencode-plugins/commit/d79c79b48ba09d5770c7586799f856237f3b00af))
