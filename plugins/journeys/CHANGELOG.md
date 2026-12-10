## journeys [0.8.1](https://github.com/srobroek/harness-plugins/compare/journeys--v0.8.0...journeys--v0.8.1) (2026-12-10)

### Bug Fixes

* restore standalone pi-subagents support and drop Kiro Crew routes ([#477](https://github.com/srobroek/harness-plugins/issues/477)) ([33119e2](https://github.com/srobroek/harness-plugins/commit/33119e24b981fd3b9cc4cef51457b5d18568cc94)), references [#453](https://github.com/srobroek/harness-plugins/issues/453) [#454](https://github.com/srobroek/harness-plugins/issues/454) [414-#418](https://github.com/414-/issues/418) [#425](https://github.com/srobroek/harness-plugins/issues/425) [#434](https://github.com/srobroek/harness-plugins/issues/434) [#435](https://github.com/srobroek/harness-plugins/issues/435) [437-#446](https://github.com/437-/issues/446) [#450](https://github.com/srobroek/harness-plugins/issues/450) [#456](https://github.com/srobroek/harness-plugins/issues/456) [#459](https://github.com/srobroek/harness-plugins/issues/459) [#417](https://github.com/srobroek/harness-plugins/issues/417) [#422](https://github.com/srobroek/harness-plugins/issues/422) [#423](https://github.com/srobroek/harness-plugins/issues/423) [#412](https://github.com/srobroek/harness-plugins/issues/412) [#424](https://github.com/srobroek/harness-plugins/issues/424) [#421](https://github.com/srobroek/harness-plugins/issues/421) [#462](https://github.com/srobroek/harness-plugins/issues/462)

## journeys [0.8.0](https://github.com/srobroek/harness-plugins/compare/journeys--v0.7.1...journeys--v0.8.0) (2026-12-09)

### Features

* Kiro Crew routes that seed a named agent file and model (X509) ([#459](https://github.com/srobroek/harness-plugins/issues/459)) ([f5f6a0e](https://github.com/srobroek/harness-plugins/commit/f5f6a0e43d88b82e56d9810b0d724cd21aec04d2))

## journeys [0.7.1](https://github.com/srobroek/harness-plugins/compare/journeys--v0.7.0...journeys--v0.7.1) (2026-12-08)

## journeys [0.7.0](https://github.com/srobroek/harness-plugins/compare/journeys--v0.6.7...journeys--v0.7.0) (2026-12-08)

### Features

* **journeys:** run the journey-driven campaign as a Kiro Crew workflow ([9eb9c04](https://github.com/srobroek/harness-plugins/commit/9eb9c0485da38227f6065c5910cca89166291060))

## journeys [0.6.7](https://github.com/srobroek/harness-plugins/compare/journeys--v0.6.6...journeys--v0.6.7) (2026-12-05)

### Bug Fixes

* **journeys:** prune confirmation names scope and retention; lint reports scalar steps and blank required fields ([#360](https://github.com/srobroek/harness-plugins/issues/360)) ([5e94347](https://github.com/srobroek/harness-plugins/commit/5e943472ef23523ae809dfa2e40b807c646676b6))

## journeys [0.6.6](https://github.com/srobroek/harness-plugins/compare/journeys--v0.6.5...journeys--v0.6.6) (2026-12-05)

## journeys [0.6.5](https://github.com/srobroek/harness-plugins/compare/journeys--v0.6.4...journeys--v0.6.5) (2026-12-05)

### Bug Fixes

* **agents:** stop pinning tool allowlists on shipped children ([#290](https://github.com/srobroek/harness-plugins/issues/290)) ([750e46a](https://github.com/srobroek/harness-plugins/commit/750e46af91b6e3a5588d602de119711231c5e0c9))

## journeys [0.6.4](https://github.com/srobroek/harness-plugins/compare/journeys--v0.6.3...journeys--v0.6.4) (2026-11-29)

### Bug Fixes

* ship trunk-dev and worktrunk to OMP, bound the provisioning hook, fail the Claude agent guard closed ([0411610](https://github.com/srobroek/harness-plugins/commit/041161067223ab93ba3ce802d60ef4c64e91b0e0)), closes [#170](https://github.com/srobroek/harness-plugins/issues/170)

## journeys [0.6.3](https://github.com/srobroek/harness-plugins/compare/journeys--v0.6.2...journeys--v0.6.3) (2026-11-25)

### Bug Fixes

* **journeys:** give the Pi journey validator no skills, as on OpenCode ([ac4f496](https://github.com/srobroek/harness-plugins/commit/ac4f496a4227372bfb62941306f935d7a5838cbf))

## journeys [0.6.2](https://github.com/srobroek/harness-plugins/compare/journeys--v0.6.1...journeys--v0.6.2) (2026-11-25)

### Bug Fixes

* **journeys:** let the Pi journey agents create files and call journeys tools ([21ce6d7](https://github.com/srobroek/harness-plugins/commit/21ce6d7564a319f697ab2fabcf423495ffdaa374))

## journeys [0.6.1](https://github.com/srobroek/harness-plugins/compare/journeys--v0.6.0...journeys--v0.6.1) (2026-11-24)

## journeys [0.6.0](https://github.com/srobroek/harness-plugins/compare/journeys--v0.5.1...journeys--v0.6.0) (2026-11-23)

### Features

* **journeys:** finish Pi tool adapter ([1ed7e5e](https://github.com/srobroek/harness-plugins/commit/1ed7e5ebf8b66036762dc28d62eaf29fc1a79aed))

### Bug Fixes

* **journeys:** keep validator hidden in generated agents ([3b2dced](https://github.com/srobroek/harness-plugins/commit/3b2dcedc238f49a5e4ce3eb1449419124e8c0779))
* **journeys:** package Pi extension assets ([62ad390](https://github.com/srobroek/harness-plugins/commit/62ad3909c8d7f81029479154a4be35738f384c49))
* **journeys:** resolve bundled Pi assets ([0e43d23](https://github.com/srobroek/harness-plugins/commit/0e43d23a3cf079d3db8bd6f9528377719e836f5c))
* **journeys:** restore source agent descriptions ([4121f30](https://github.com/srobroek/harness-plugins/commit/4121f30f3c3c5810f04f85dd24631ea5ecda2c32))

## journeys [0.5.1](https://github.com/srobroek/harness-plugins/compare/journeys--v0.5.0...journeys--v0.5.1) (2026-11-23)

### Bug Fixes

* make every plugin agent's OMP form correct ([96b7bfe](https://github.com/srobroek/harness-plugins/commit/96b7bfea3c35017b34a28f59e81fb059f6c68a24))

# Changelog

## [0.5.0](https://github.com/srobroek/opencode-plugins/compare/journeys--v0.4.0...journeys--v0.5.0) (2026-11-20)


### Features

* plugin scan fixes, wider agent access and the plugin-audit plugin ([9c71525](https://github.com/srobroek/opencode-plugins/commit/9c7152559776aaf80cfed9626d78bafdd845fa9a))

## [0.4.0](https://github.com/srobroek/opencode-plugins/compare/journeys--v0.3.0...journeys--v0.4.0) (2026-11-19)


### Features

* beads, speckit and journeys in Claude Code; translated subagents instead of raw OpenCode agents ([e5fcc23](https://github.com/srobroek/opencode-plugins/commit/e5fcc2338e0846cbebc3370f65826cf2edf137bc))
* **toolchain:** prescriptive testing and quality concerns for every language ([2cbcb66](https://github.com/srobroek/opencode-plugins/commit/2cbcb66c2e4589eccf2553d324d83680744cd6d7))

## [0.3.0](https://github.com/srobroek/opencode-plugins/compare/journeys--v0.2.1...journeys--v0.3.0) (2026-11-11)


### Features

* cap every shipped agent with a step limit ([#123](https://github.com/srobroek/opencode-plugins/issues/123)) ([7b3b60f](https://github.com/srobroek/opencode-plugins/commit/7b3b60f84ac4aabcf8d5d649042e26054f79b0f4))

## [0.2.1](https://github.com/srobroek/opencode-plugins/compare/journeys--v0.2.0...journeys--v0.2.1) (2026-10-27)


### Performance

* **journeys:** make the journey agents' allowlists hold and hide them ([d5d0929](https://github.com/srobroek/opencode-plugins/commit/d5d09297e678e394af5910e12c2029d7114a0355))

## [0.2.0](https://github.com/srobroek/opencode-plugins/compare/journeys--v0.1.0...journeys--v0.2.0) (2026-10-27)


### Features

* **journeys:** give journey-validator a 400-step budget ([fae4055](https://github.com/srobroek/opencode-plugins/commit/fae4055cd480f8dd811737721fb031c23e62b9c6))
* **journeys:** port journeys tools, skills and scribe/validator subagents ([88b9fec](https://github.com/srobroek/opencode-plugins/commit/88b9fec97bde041f9894937e6d2c19f3364447b7))
* **lib:** honour metadata opencode/autoinvoke in shipped SKILL.md files ([881e7df](https://github.com/srobroek/opencode-plugins/commit/881e7df220095d0155b07437e733fdb795d9279b))
* **lib:** register shipped agent files and content-only plugins ([df7fa53](https://github.com/srobroek/opencode-plugins/commit/df7fa53ac93f0327a1735fcf1e5c6017d0216754))
* **model-roles:** tiers derived from the catalog, reviewer tier and one-time classification ([4265016](https://github.com/srobroek/opencode-plugins/commit/42650166140c1fada15bda5066d235fdf5fce327))


### Performance

* give shipped subagents tool allowlists ([014fffb](https://github.com/srobroek/opencode-plugins/commit/014fffb403fd1363f494af84c63bf93074af6d20))
* **journeys:** route the six journey skills through one journeys-guide listing entry ([bf326a7](https://github.com/srobroek/opencode-plugins/commit/bf326a7b5676d098c9a0347d861863d00a8e81d7))
* lead every tool description with a first line under 120 characters ([74b65d9](https://github.com/srobroek/opencode-plugins/commit/74b65d9f446fcc535320b7c320ccaf8482d594df))
* shorten skill descriptions and hide pure reference skills from the listing ([51841bd](https://github.com/srobroek/opencode-plugins/commit/51841bd68ae7fe809711430fe3430b75b63e81c0))
