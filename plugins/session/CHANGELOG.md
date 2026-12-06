## session [1.0.4](https://github.com/srobroek/harness-plugins/compare/session--v1.0.3...session--v1.0.4) (2026-12-06)

### Bug Fixes

* **session:** match the fine-grained github_pat_ token shape, not any identifier ([#388](https://github.com/srobroek/harness-plugins/issues/388)) ([e9decf6](https://github.com/srobroek/harness-plugins/commit/e9decf6abf026bafb18ac749483de2f0249ae4c8))

## session [1.0.3](https://github.com/srobroek/harness-plugins/compare/session--v1.0.2...session--v1.0.3) (2026-12-05)

### Bug Fixes

* **session:** redact ASIA temporary AWS keys and github_pat_ tokens ([#383](https://github.com/srobroek/harness-plugins/issues/383)) ([749e2a1](https://github.com/srobroek/harness-plugins/commit/749e2a1edc7fba1ae0abf2a81fca40877f7a1796))

## session [1.0.2](https://github.com/srobroek/harness-plugins/compare/session--v1.0.1...session--v1.0.2) (2026-12-05)

### Bug Fixes

* **lib:** settle a subprocess whose pipe a descendant holds, and verify cut-off mutations ([#342](https://github.com/srobroek/harness-plugins/issues/342)) ([8fd6bd8](https://github.com/srobroek/harness-plugins/commit/8fd6bd8df1c19fab2618a0965c620093aa1444c6))

## session [1.0.1](https://github.com/srobroek/harness-plugins/compare/session--v1.0.0...session--v1.0.1) (2026-12-05)

### Bug Fixes

* **session:** stop a context listing whose cursor repeats ([#339](https://github.com/srobroek/harness-plugins/issues/339)) ([a7eec2d](https://github.com/srobroek/harness-plugins/commit/a7eec2d1fcddf222364e3bcc21cd95bdbdde551b))

## session [1.0.0](https://github.com/srobroek/harness-plugins/compare/session--v0.4.3...session--v1.0.0) (2026-12-04)

### ⚠ BREAKING CHANGES

* **beads:** @srobroek/pi-safety no longer ships child-gates or
child-gates-plan.js. Install @srobroek/pi-child-gates for them.

* chore: update bun.lock for the child-gates workspace

### Bug Fixes

* **beads:** escaped quotes and cd prefix in gates; child-gates as its own package ([21cb2eb](https://github.com/srobroek/harness-plugins/commit/21cb2eb1917d4473e5c250155962e6b9a7441c13))

## session [0.4.3](https://github.com/srobroek/harness-plugins/compare/session--v0.4.2...session--v0.4.3) (2026-11-29)

### Bug Fixes

* seven code-challenge findings in lib, session, safety, find-tools, model-roles and code-challenge ([b4a1cca](https://github.com/srobroek/harness-plugins/commit/b4a1cca67dec404fd48919ef92e62fb5cb63201a))

## session [0.4.2](https://github.com/srobroek/harness-plugins/compare/session--v0.4.1...session--v0.4.2) (2026-11-24)

## session [0.4.1](https://github.com/srobroek/harness-plugins/compare/session--v0.4.0...session--v0.4.1) (2026-11-21)

# Changelog

## [0.4.0](https://github.com/srobroek/opencode-plugins/compare/session--v0.3.0...session--v0.4.0) (2026-11-20)


### Features

* plugin scan fixes, wider agent access and the plugin-audit plugin ([9c71525](https://github.com/srobroek/opencode-plugins/commit/9c7152559776aaf80cfed9626d78bafdd845fa9a))

## [0.3.0](https://github.com/srobroek/opencode-plugins/compare/session--v0.2.0...session--v0.3.0) (2026-11-19)


### Features

* stop long tools and their processes on ToolContext.signal ([94c0ac5](https://github.com/srobroek/opencode-plugins/commit/94c0ac59e12df53eee73d3152da8523f10148bb0))


### Bug Fixes

* **beads:** decide the actor gate on the parsed command, not re-joined argv ([#187](https://github.com/srobroek/opencode-plugins/issues/187)) ([9eaabde](https://github.com/srobroek/opencode-plugins/commit/9eaabde95f1dd57d0a650a8c6435455c004e28d2))

## [0.2.0](https://github.com/srobroek/opencode-plugins/compare/session--v0.1.0...session--v0.2.0) (2026-10-27)


### Features

* **agent-efficiency:** run bash tool calls as the built-in shell tool ([bdca7d7](https://github.com/srobroek/opencode-plugins/commit/bdca7d779c47d9cd2cdc6db8d8a8d5f78a3ba8cc))
* **agent-mechanic:** mechanic subagent for mechanical edits ([8c02def](https://github.com/srobroek/opencode-plugins/commit/8c02def8db2cd5e451c8cb653e073166dfdeff80))
* generate Claude Code and Codex marketplaces ([59ae2a2](https://github.com/srobroek/opencode-plugins/commit/59ae2a2775ec41c30b57570f84ce7f7052a49f7f))
* **session:** add session_resume tool and resume-session skill ([3361876](https://github.com/srobroek/opencode-plugins/commit/3361876cd36c2bda94aac8b78edecea9a65ef026))


### Bug Fixes

* **lib:** accept numeric signal codes from @types/bun 1.4.4 ([a3d2e42](https://github.com/srobroek/opencode-plugins/commit/a3d2e4225211d1a288fa3fed561e1c9d8e696284))
* **session:** guard opencode api reads against lost exit events ([1e324c2](https://github.com/srobroek/opencode-plugins/commit/1e324c25e15d502dbe11aaa10d6ddea5e7a100f8))
* **session:** skip git for a directory that no longer exists ([f9eb522](https://github.com/srobroek/opencode-plugins/commit/f9eb5226f5b9b2e8870cf2ff3b6ae1fd279620e7))


### Performance

* lead every tool description with a first line under 120 characters ([74b65d9](https://github.com/srobroek/opencode-plugins/commit/74b65d9f446fcc535320b7c320ccaf8482d594df))
* shorten skill descriptions and hide pure reference skills from the listing ([51841bd](https://github.com/srobroek/opencode-plugins/commit/51841bd68ae7fe809711430fe3430b75b63e81c0))


### Refactors

* **session:** move the transcript normalizer into lib ([ef1e36e](https://github.com/srobroek/opencode-plugins/commit/ef1e36e7e593380b3737a7c0f77ad75213a53b4d))
