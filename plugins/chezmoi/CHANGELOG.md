## chezmoi [1.0.1](https://github.com/srobroek/harness-plugins/compare/chezmoi--v1.0.0...chezmoi--v1.0.1) (2026-12-04)

### Bug Fixes

* retire beads, worktrunk, trunk-dev and chezmoi gates (guidance only) ([#294](https://github.com/srobroek/harness-plugins/issues/294)) ([19eab97](https://github.com/srobroek/harness-plugins/commit/19eab97fee1e3eb8719838e4ba2a9a8d87c3ea9e))

## chezmoi [1.0.0](https://github.com/srobroek/harness-plugins/compare/chezmoi--v0.7.2...chezmoi--v1.0.0) (2026-12-04)

### ⚠ BREAKING CHANGES

* **beads:** @srobroek/pi-safety no longer ships child-gates or
child-gates-plan.js. Install @srobroek/pi-child-gates for them.

* chore: update bun.lock for the child-gates workspace

### Bug Fixes

* **beads:** escaped quotes and cd prefix in gates; child-gates as its own package ([21cb2eb](https://github.com/srobroek/harness-plugins/commit/21cb2eb1917d4473e5c250155962e6b9a7441c13))

## chezmoi [0.7.2](https://github.com/srobroek/harness-plugins/compare/chezmoi--v0.7.1...chezmoi--v0.7.2) (2026-11-24)

## chezmoi [0.7.1](https://github.com/srobroek/harness-plugins/compare/chezmoi--v0.7.0...chezmoi--v0.7.1) (2026-11-24)

### Bug Fixes

* **chezmoi:** make the 1Password helper conditional ([fcc0369](https://github.com/srobroek/harness-plugins/commit/fcc0369e26f030556ab7d38e2a99bab2b51591fa))

## chezmoi [0.7.0](https://github.com/srobroek/harness-plugins/compare/chezmoi--v0.6.0...chezmoi--v0.7.0) (2026-11-23)

### Features

* **chezmoi:** add pi write guard ([b462296](https://github.com/srobroek/harness-plugins/commit/b4622966c11a824e069390597019f0b4bbca10b8))

## chezmoi [0.6.0](https://github.com/srobroek/harness-plugins/compare/chezmoi--v0.5.0...chezmoi--v0.6.0) (2026-11-21)

### Features

* **chezmoi:** fix one-off host changes directly instead of adding reconcile scripts ([92e3b16](https://github.com/srobroek/harness-plugins/commit/92e3b16cbf2ee80520cb59e47176ef945157a259))

# Changelog

## [0.5.0](https://github.com/srobroek/opencode-plugins/compare/chezmoi--v0.4.0...chezmoi--v0.5.0) (2026-11-20)


### Features

* plugin scan fixes, wider agent access and the plugin-audit plugin ([9c71525](https://github.com/srobroek/opencode-plugins/commit/9c7152559776aaf80cfed9626d78bafdd845fa9a))


### Bug Fixes

* **chezmoi:** allow writes to seed-once create_ targets ([#261](https://github.com/srobroek/opencode-plugins/issues/261)) ([bb00818](https://github.com/srobroek/opencode-plugins/commit/bb00818637ddfca7190a8105d3ee174f1268d1f4))

## [0.4.0](https://github.com/srobroek/opencode-plugins/compare/chezmoi--v0.3.0...chezmoi--v0.4.0) (2026-11-12)


### Features

* **safety:** refuse direct 1Password reads and literal secrets in commands, pointing to fnox ([#131](https://github.com/srobroek/opencode-plugins/issues/131)) ([36cd391](https://github.com/srobroek/opencode-plugins/commit/36cd3912e954c1078b808802b069d7010d8f319f))

## [0.3.0](https://github.com/srobroek/opencode-plugins/compare/chezmoi--v0.2.0...chezmoi--v0.3.0) (2026-11-11)


### Features

* **agent-efficiency:** add lead routing, a foreground sleep guard and subagent scratch reminders ([#122](https://github.com/srobroek/opencode-plugins/issues/122)) ([34bdb2d](https://github.com/srobroek/opencode-plugins/commit/34bdb2d512109065956f88397bd2dc8e6e99ecd3))

## [0.2.0](https://github.com/srobroek/opencode-plugins/compare/chezmoi--v0.1.0...chezmoi--v0.2.0) (2026-10-27)


### Features

* **agent-efficiency:** run bash tool calls as the built-in shell tool ([bdca7d7](https://github.com/srobroek/opencode-plugins/commit/bdca7d779c47d9cd2cdc6db8d8a8d5f78a3ba8cc))
* **chezmoi:** port managed-file guard and chezmoi-editor skill ([08817a5](https://github.com/srobroek/opencode-plugins/commit/08817a50a7eff849cb26272f3feffec53b32cfba))
* **journeys:** port journeys tools, skills and scribe/validator subagents ([88b9fec](https://github.com/srobroek/opencode-plugins/commit/88b9fec97bde041f9894937e6d2c19f3364447b7))
* **lib:** honour metadata opencode/autoinvoke in shipped SKILL.md files ([881e7df](https://github.com/srobroek/opencode-plugins/commit/881e7df220095d0155b07437e733fdb795d9279b))
* **lib:** register shipped agent files and content-only plugins ([df7fa53](https://github.com/srobroek/opencode-plugins/commit/df7fa53ac93f0327a1735fcf1e5c6017d0216754))


### Bug Fixes

* **chezmoi:** guard chezmoi probes against lost exit events ([cc30a03](https://github.com/srobroek/opencode-plugins/commit/cc30a03639f5be8190b02587083b12d00b8f3a0f))
* **lib:** accept numeric signal codes from @types/bun 1.4.4 ([a3d2e42](https://github.com/srobroek/opencode-plugins/commit/a3d2e4225211d1a288fa3fed561e1c9d8e696284))


### Performance

* shorten skill descriptions and hide pure reference skills from the listing ([51841bd](https://github.com/srobroek/opencode-plugins/commit/51841bd68ae7fe809711430fe3430b75b63e81c0))
