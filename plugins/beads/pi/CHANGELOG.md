## beads [2.8.1](https://github.com/srobroek/harness-plugins/compare/beads--v2.8.0...beads--v2.8.1) (2026-12-10)

### Bug Fixes

* restore standalone pi-subagents support and drop Kiro Crew routes ([#477](https://github.com/srobroek/harness-plugins/issues/477)) ([33119e2](https://github.com/srobroek/harness-plugins/commit/33119e24b981fd3b9cc4cef51457b5d18568cc94)), references [#453](https://github.com/srobroek/harness-plugins/issues/453) [#454](https://github.com/srobroek/harness-plugins/issues/454) [414-#418](https://github.com/414-/issues/418) [#425](https://github.com/srobroek/harness-plugins/issues/425) [#434](https://github.com/srobroek/harness-plugins/issues/434) [#435](https://github.com/srobroek/harness-plugins/issues/435) [437-#446](https://github.com/437-/issues/446) [#450](https://github.com/srobroek/harness-plugins/issues/450) [#456](https://github.com/srobroek/harness-plugins/issues/456) [#459](https://github.com/srobroek/harness-plugins/issues/459) [#417](https://github.com/srobroek/harness-plugins/issues/417) [#422](https://github.com/srobroek/harness-plugins/issues/422) [#423](https://github.com/srobroek/harness-plugins/issues/423) [#412](https://github.com/srobroek/harness-plugins/issues/412) [#424](https://github.com/srobroek/harness-plugins/issues/424) [#421](https://github.com/srobroek/harness-plugins/issues/421) [#462](https://github.com/srobroek/harness-plugins/issues/462)

## beads [2.8.0](https://github.com/srobroek/harness-plugins/compare/beads--v2.7.4...beads--v2.8.0) (2026-12-09)

### Features

* Kiro Crew routes that seed a named agent file and model (X509) ([#459](https://github.com/srobroek/harness-plugins/issues/459)) ([f5f6a0e](https://github.com/srobroek/harness-plugins/commit/f5f6a0e43d88b82e56d9810b0d724cd21aec04d2))

## beads [2.7.4](https://github.com/srobroek/harness-plugins/compare/beads--v2.7.3...beads--v2.7.4) (2026-12-08)

### Bug Fixes

* **beads:** track Bead: handoffs over Kiro Crew spawn_run (S36 G3) ([2074742](https://github.com/srobroek/harness-plugins/commit/2074742fe4360e9d9b33639788ef12811a08d86e)), closes [#438](https://github.com/srobroek/harness-plugins/issues/438)

## beads [2.7.3](https://github.com/srobroek/harness-plugins/compare/beads--v2.7.2...beads--v2.7.3) (2026-12-07)

## beads [2.7.2](https://github.com/srobroek/harness-plugins/compare/beads--v2.7.1...beads--v2.7.2) (2026-12-07)

### Bug Fixes

* **beads:** show the guarded reassign on a refused claim and on Claude Code ([7b29e95](https://github.com/srobroek/harness-plugins/commit/7b29e95bdef18e5e62507d9cf0d5978e15e39813))

## beads [2.7.1](https://github.com/srobroek/harness-plugins/compare/beads--v2.7.0...beads--v2.7.1) (2026-12-07)

### Bug Fixes

* **beads:** hold the write lock to the honest-mistake standard ([6566592](https://github.com/srobroek/harness-plugins/commit/6566592308e1ff2f1b73074b20a163d16bb99ea6))

## beads [2.7.0](https://github.com/srobroek/harness-plugins/compare/beads--v2.6.9...beads--v2.7.0) (2026-12-07)

### Features

* **beads:** new ledgers turn on the events journal ([#404](https://github.com/srobroek/harness-plugins/issues/404)) ([7e61eaa](https://github.com/srobroek/harness-plugins/commit/7e61eaaf51b194af218996ee50554788853c22f0))

## beads [2.6.9](https://github.com/srobroek/harness-plugins/compare/beads--v2.6.8...beads--v2.6.9) (2026-12-06)

### Bug Fixes

* **beads:** accept cd ~/... before bd writes ([5f40c3d](https://github.com/srobroek/harness-plugins/commit/5f40c3d02a324819ae59075bd5e6b7897cdca80c))

## beads [2.6.8](https://github.com/srobroek/harness-plugins/compare/beads--v2.6.7...beads--v2.6.8) (2026-12-06)

### Bug Fixes

* **beads:** find the store by walking ancestors the way bd does ([35b332f](https://github.com/srobroek/harness-plugins/commit/35b332f8624bd4c056cc1a0a5d6165c85f390188))

## beads [2.6.7](https://github.com/srobroek/harness-plugins/compare/beads--v2.6.6...beads--v2.6.7) (2026-12-05)

### Bug Fixes

* **child-gates:** audit fixes for registration lifecycle and placement reads ([#348](https://github.com/srobroek/harness-plugins/issues/348)) ([72db0a6](https://github.com/srobroek/harness-plugins/commit/72db0a64e5846f2a524550d954bbb09ea5aac9e5))

## beads [2.6.6](https://github.com/srobroek/harness-plugins/compare/beads--v2.6.5...beads--v2.6.6) (2026-12-05)

### Bug Fixes

* **beads:** the write lock refuses a cd to a missing directory and cd -P through .. ([#377](https://github.com/srobroek/harness-plugins/issues/377)) ([ec5626b](https://github.com/srobroek/harness-plugins/commit/ec5626b1775337752b25940e5e71a0adc618b4cf))

## beads [2.6.5](https://github.com/srobroek/harness-plugins/compare/beads--v2.6.4...beads--v2.6.5) (2026-12-05)

### Bug Fixes

* **beads:** exempt exact name-only shapes from the embedded write lock, and tell a refused agent not to work around it ([#345](https://github.com/srobroek/harness-plugins/issues/345)) ([7e270bd](https://github.com/srobroek/harness-plugins/commit/7e270bd9b93a5ed54f28efe53fda5c4103d9bea8))

## beads [2.6.4](https://github.com/srobroek/harness-plugins/compare/beads--v2.6.3...beads--v2.6.4) (2026-12-05)

### Bug Fixes

* **beads:** show the guarded reassign when bd refuses a claim made by this session's old actor ([#346](https://github.com/srobroek/harness-plugins/issues/346)) ([7a87489](https://github.com/srobroek/harness-plugins/commit/7a874897fc80381148ec0aaefe70022323d89229))

## beads [2.6.3](https://github.com/srobroek/harness-plugins/compare/beads--v2.6.2...beads--v2.6.3) (2026-12-05)

### Bug Fixes

* **lib:** settle a subprocess whose pipe a descendant holds, and verify cut-off mutations ([#342](https://github.com/srobroek/harness-plugins/issues/342)) ([8fd6bd8](https://github.com/srobroek/harness-plugins/commit/8fd6bd8df1c19fab2618a0965c620093aa1444c6))

## beads [2.6.2](https://github.com/srobroek/harness-plugins/compare/beads--v2.6.1...beads--v2.6.2) (2026-12-05)

### Bug Fixes

* **beads:** report a cyclic parent link in the overview instead of crashing ([#336](https://github.com/srobroek/harness-plugins/issues/336)) ([3c749c1](https://github.com/srobroek/harness-plugins/commit/3c749c1467b0940332752b1e59c4fcdd826745a8))

## beads [2.6.1](https://github.com/srobroek/harness-plugins/compare/beads--v2.6.0...beads--v2.6.1) (2026-12-05)

### Bug Fixes

* **beads:** refuse a spawn when the routing decision throws ([#327](https://github.com/srobroek/harness-plugins/issues/327)) ([a208f50](https://github.com/srobroek/harness-plugins/commit/a208f50baa901290e64c8e8d473f822b8b720bd4))

## beads [2.6.0](https://github.com/srobroek/harness-plugins/compare/beads--v2.5.1...beads--v2.6.0) (2026-12-05)

### Features

* **beads:** configurable release tag prefix for beads_slice cut ([#330](https://github.com/srobroek/harness-plugins/issues/330)) ([cfb62ef](https://github.com/srobroek/harness-plugins/commit/cfb62ef5160bfb45ed527632849edac414fd874f))

## beads [2.5.1](https://github.com/srobroek/harness-plugins/compare/beads--v2.5.0...beads--v2.5.1) (2026-12-05)

## beads [2.5.0](https://github.com/srobroek/harness-plugins/compare/beads--v2.4.1...beads--v2.5.0) (2026-12-05)

### Features

* **beads:** name the host in every actor ([4cfa995](https://github.com/srobroek/harness-plugins/commit/4cfa9956763b0eaebbaa6ba6e0c9d8c0a895b5e6))

## beads [2.4.1](https://github.com/srobroek/harness-plugins/compare/beads--v2.4.0...beads--v2.4.1) (2026-12-05)

### Bug Fixes

* **beads:** let the write lock pass commands that only handle the bd binary as a file ([6af28a9](https://github.com/srobroek/harness-plugins/commit/6af28a9f9e01d8245611fcd09296053cf9dc43bb))

## beads [2.4.0](https://github.com/srobroek/harness-plugins/compare/beads--v2.3.2...beads--v2.4.0) (2026-12-05)

### Features

* **beads:** add the beads_slice tool and the release-slices preflight check ([#307](https://github.com/srobroek/harness-plugins/issues/307)) ([a223206](https://github.com/srobroek/harness-plugins/commit/a223206f65902d7dff42b8fdf7324211be133347))

## beads [2.3.2](https://github.com/srobroek/harness-plugins/compare/beads--v2.3.1...beads--v2.3.2) (2026-12-05)

### Bug Fixes

* **beads:** tidy preflight and say what a retired store does ([#313](https://github.com/srobroek/harness-plugins/issues/313)) ([41ed8a1](https://github.com/srobroek/harness-plugins/commit/41ed8a19e4ef2457a64f0408c0622881b3f836d0))

## beads [2.3.1](https://github.com/srobroek/harness-plugins/compare/beads--v2.3.0...beads--v2.3.1) (2026-12-05)

## beads [2.3.0](https://github.com/srobroek/harness-plugins/compare/beads--v2.2.0...beads--v2.3.0) (2026-12-05)

### Features

* **beads:** hide the Beads tools and skill without a store ([#309](https://github.com/srobroek/harness-plugins/issues/309)) ([8375f31](https://github.com/srobroek/harness-plugins/commit/8375f314cea217da32c0a3c236d76d661bf83efc))

## beads [2.2.0](https://github.com/srobroek/harness-plugins/compare/beads--v2.1.1...beads--v2.2.0) (2026-12-05)

### Features

* **beads:** fold the beads skills into one beads-guide skill ([#306](https://github.com/srobroek/harness-plugins/issues/306)) ([dac13cb](https://github.com/srobroek/harness-plugins/commit/dac13cb58841044c37e63d22aa40a1b7cdc70f54))
* **beads:** warn when bd create breaks release-slice rules ([#304](https://github.com/srobroek/harness-plugins/issues/304)) ([e365d84](https://github.com/srobroek/harness-plugins/commit/e365d84aa4d6f6dfbee67f72428c73f23bd8bab1))

### Bug Fixes

* **agents:** stop pinning tool allowlists on shipped children ([#290](https://github.com/srobroek/harness-plugins/issues/290)) ([750e46a](https://github.com/srobroek/harness-plugins/commit/750e46af91b6e3a5588d602de119711231c5e0c9))

## beads [2.1.1](https://github.com/srobroek/harness-plugins/compare/beads--v2.1.0...beads--v2.1.1) (2026-12-04)

### Bug Fixes

* retire beads, worktrunk, trunk-dev and chezmoi gates (guidance only) ([#294](https://github.com/srobroek/harness-plugins/issues/294)) ([19eab97](https://github.com/srobroek/harness-plugins/commit/19eab97fee1e3eb8719838e4ba2a9a8d87c3ea9e))

## beads [2.1.0](https://github.com/srobroek/harness-plugins/compare/beads--v2.0.1...beads--v2.1.0) (2026-12-04)

### Features

* **beads:** return compact JSON from beads_overview by default ([54b2daa](https://github.com/srobroek/harness-plugins/commit/54b2daaa6ca3d2143a3b8a24a53823ac9ac2ae5c))

## beads [2.0.1](https://github.com/srobroek/harness-plugins/compare/beads--v2.0.0...beads--v2.0.1) (2026-12-04)

## beads [2.0.0](https://github.com/srobroek/harness-plugins/compare/beads--v1.11.1...beads--v2.0.0) (2026-12-04)

### ⚠ BREAKING CHANGES

* **beads:** @srobroek/pi-safety no longer ships child-gates or
child-gates-plan.js. Install @srobroek/pi-child-gates for them.

* chore: update bun.lock for the child-gates workspace

### Bug Fixes

* **beads:** escaped quotes and cd prefix in gates; child-gates as its own package ([21cb2eb](https://github.com/srobroek/harness-plugins/commit/21cb2eb1917d4473e5c250155962e6b9a7441c13))

## beads [1.11.1](https://github.com/srobroek/harness-plugins/compare/beads--v1.11.0...beads--v1.11.1) (2026-12-04)

### Bug Fixes

* **beads:** look a redirected or wrapped bd close up where the write planner places it ([6b4c548](https://github.com/srobroek/harness-plugins/commit/6b4c54841076b184f63d0a853b1f97cdd0f9ad9d)), closes [#285](https://github.com/srobroek/harness-plugins/issues/285) [#285](https://github.com/srobroek/harness-plugins/issues/285) [#285](https://github.com/srobroek/harness-plugins/issues/285) [#285](https://github.com/srobroek/harness-plugins/issues/285) [#285](https://github.com/srobroek/harness-plugins/issues/285) [#285](https://github.com/srobroek/harness-plugins/issues/285)

## beads [1.11.0](https://github.com/srobroek/harness-plugins/compare/beads--v1.10.0...beads--v1.11.0) (2026-12-04)

### Features

* **beads:** add the beads_overview tool and /beads-overview command ([7986de1](https://github.com/srobroek/harness-plugins/commit/7986de1678f5059233d3100b6790f4d52d4edff0)), closes [#284](https://github.com/srobroek/harness-plugins/issues/284) [#quot](https://github.com/srobroek/harness-plugins/issues/quot)

## beads [1.10.0](https://github.com/srobroek/harness-plugins/compare/beads--v1.9.0...beads--v1.10.0) (2026-12-03)

### Features

* **remote-workers:** rename the offload plugin to remote-workers ([96c5948](https://github.com/srobroek/harness-plugins/commit/96c5948985d797de427c23fb5b4071a2dce10063))

## beads [1.9.0](https://github.com/srobroek/harness-plugins/compare/beads--v1.8.0...beads--v1.9.0) (2026-12-02)

### Features

* **beads:** federated-ledger rules for a ledger shared across hosts ([88d34db](https://github.com/srobroek/harness-plugins/commit/88d34db511f57eb5fcdcc084d8e8051e67378a52))

## beads [1.8.0](https://github.com/srobroek/harness-plugins/compare/beads--v1.7.1...beads--v1.8.0) (2026-12-02)

### Features

* **beads:** add beads-hygiene ledger audit skill and ledger-auditor agents ([611b67a](https://github.com/srobroek/harness-plugins/commit/611b67a0a6e02ec7a1917170843feb946766a4a7))

## beads [1.7.1](https://github.com/srobroek/harness-plugins/compare/beads--v1.7.0...beads--v1.7.1) (2026-12-01)

### Bug Fixes

* **beads:** honor explicitly retired ledgers in Pi writes ([9f85b2c](https://github.com/srobroek/harness-plugins/commit/9f85b2ca215e963ee885746468ca7c1a23f41e4a))

## beads [1.7.0](https://github.com/srobroek/harness-plugins/compare/beads--v1.6.3...beads--v1.7.0) (2026-12-01)

### Features

* **speckit-beads:** watch for newly ready implementation beads ([3b24bf1](https://github.com/srobroek/harness-plugins/commit/3b24bf1cfc1f8850d4dc90016eaa7728082ac474))

## beads [1.6.3](https://github.com/srobroek/harness-plugins/compare/beads--v1.6.2...beads--v1.6.3) (2026-11-30)

### Bug Fixes

* **beads:** allow a guarded reopen of unassigned beads ([cbba0bf](https://github.com/srobroek/harness-plugins/commit/cbba0bf9a7ea4557513dcb123c9c5a2fe8ab4b39))

## beads [1.6.2](https://github.com/srobroek/harness-plugins/compare/beads--v1.6.1...beads--v1.6.2) (2026-11-29)

### Bug Fixes

* **beads:** judge only a gh in command position in the PR bead-link gate ([337f18f](https://github.com/srobroek/harness-plugins/commit/337f18f0ef54264dfd2d2abe1083e97a6ccf3b42))

## beads [1.6.1](https://github.com/srobroek/harness-plugins/compare/beads--v1.6.0...beads--v1.6.1) (2026-11-29)

### Bug Fixes

* seven code-challenge findings in lib, session, safety, find-tools, model-roles and code-challenge ([b4a1cca](https://github.com/srobroek/harness-plugins/commit/b4a1cca67dec404fd48919ef92e62fb5cb63201a))

## beads [1.6.0](https://github.com/srobroek/harness-plugins/compare/beads--v1.5.2...beads--v1.6.0) (2026-11-29)

### Features

* **beads:** beads-feature formula and epic-feature-task hierarchy ([d88484a](https://github.com/srobroek/harness-plugins/commit/d88484a3f9296b7faaa7cdb63e725a5c70ad1bf8)), closes [GH#852](https://github.com/srobroek/GH/issues/852) [gastownhall/beads#5754](https://github.com/gastownhall/beads/issues/5754)

## beads [1.5.2](https://github.com/srobroek/harness-plugins/compare/beads--v1.5.1...beads--v1.5.2) (2026-11-29)

### Bug Fixes

* **speckit-beads:** nest the SpecKit run under its feature epic ([3336691](https://github.com/srobroek/harness-plugins/commit/3336691aa105dc8fe37a1dfabf6c4a33007633dd))

## beads [1.5.1](https://github.com/srobroek/harness-plugins/compare/beads--v1.5.0...beads--v1.5.1) (2026-11-28)

### Bug Fixes

* **beads:** gate only lifecycle updates on pi; ignore redirections ([a6ae079](https://github.com/srobroek/harness-plugins/commit/a6ae0799b3677a093349e79ea88936b043c76090))

## beads [1.5.0](https://github.com/srobroek/harness-plugins/compare/beads--v1.4.0...beads--v1.5.0) (2026-11-27)

### Features

* **beads:** accept coder for implementer beads in FO-5 routing ([#237](https://github.com/srobroek/harness-plugins/issues/237)) ([140345c](https://github.com/srobroek/harness-plugins/commit/140345c357eec3ebf6d480bf507f537d163cf669))

## beads [1.4.0](https://github.com/srobroek/harness-plugins/compare/beads--v1.3.1...beads--v1.4.0) (2026-11-27)

### Features

* **beads:** FO-5 routing lets read-only review agents through ([#235](https://github.com/srobroek/harness-plugins/issues/235)) ([7f1da69](https://github.com/srobroek/harness-plugins/commit/7f1da69bbc12b00b1a0ca5198171a0fc8f57b92e))

## beads [1.3.1](https://github.com/srobroek/harness-plugins/compare/beads--v1.3.0...beads--v1.3.1) (2026-11-26)

### Bug Fixes

* **beads:** judge a PR for another repository by its own ledger ([1ac2595](https://github.com/srobroek/harness-plugins/commit/1ac259567fa4a1be48dd2de78a4af9d500138d40))

## beads [1.3.0](https://github.com/srobroek/harness-plugins/compare/beads--v1.2.0...beads--v1.3.0) (2026-11-26)

### Features

* **beads:** verify marked Pi background handoffs ([#224](https://github.com/srobroek/harness-plugins/issues/224)) ([6cf47e4](https://github.com/srobroek/harness-plugins/commit/6cf47e4684a1f039fc334752b9f3297a4aa4f712))

## beads [1.2.0](https://github.com/srobroek/harness-plugins/compare/beads--v1.1.1...beads--v1.2.0) (2026-11-26)

### Features

* **beads:** verify tracked Pi foreground handoffs ([#221](https://github.com/srobroek/harness-plugins/issues/221)) ([55549f3](https://github.com/srobroek/harness-plugins/commit/55549f3b842020835ab40f74a2b7ea41379fd60a))

## beads [1.1.1](https://github.com/srobroek/harness-plugins/compare/beads--v1.1.0...beads--v1.1.1) (2026-11-26)

### Bug Fixes

* **beads:** allow an owner to unblock their guarded bead ([#218](https://github.com/srobroek/harness-plugins/issues/218)) ([a20da5c](https://github.com/srobroek/harness-plugins/commit/a20da5c2a044b0f1acf9b842d183fb3ed8122913))

## beads [1.1.0](https://github.com/srobroek/harness-plugins/compare/beads--v1.0.0...beads--v1.1.0) (2026-11-26)

### Features

* **beads:** check recorded progress and acceptance at handoff ([#214](https://github.com/srobroek/harness-plugins/issues/214)) ([f462144](https://github.com/srobroek/harness-plugins/commit/f462144524aeb31bf110291370099c9073da0fb2))

## beads [1.0.0](https://github.com/srobroek/harness-plugins/compare/beads--v0.9.4...beads--v1.0.0) (2026-11-25)

### ⚠ BREAKING CHANGES

* **beads:** pi reads the beads key of `<agentDir>/settings.json`; `<agentDir>/beads.json` is no longer read. Move its object under the key.

### Features

* **beads:** read settings from pi settings.json ([3a7ed55](https://github.com/srobroek/harness-plugins/commit/3a7ed55617c75df76cf1a8134b0f5fb370bedee3))

## beads [0.9.4](https://github.com/srobroek/harness-plugins/compare/beads--v0.9.3...beads--v0.9.4) (2026-11-25)

### Bug Fixes

* **beads:** accept dotted child bead ids in the PR trailer ([#202](https://github.com/srobroek/harness-plugins/issues/202)) ([6c9464e](https://github.com/srobroek/harness-plugins/commit/6c9464e6158af172b1ba21f1fe050f51f0e01446))

## beads [0.9.3](https://github.com/srobroek/harness-plugins/compare/beads--v0.9.2...beads--v0.9.3) (2026-11-24)

## beads [0.9.2](https://github.com/srobroek/harness-plugins/compare/beads--v0.9.1...beads--v0.9.2) (2026-11-24)

## beads [0.9.1](https://github.com/srobroek/harness-plugins/compare/beads--v0.9.0...beads--v0.9.1) (2026-11-24)

### Bug Fixes

* **beads:** build close-evidence git commands from gitWrappers ([0caae40](https://github.com/srobroek/harness-plugins/commit/0caae40e06d63279d631d9914bfad9e3ce7473da))
* **beads:** make project plugin signal opt in ([e31958d](https://github.com/srobroek/harness-plugins/commit/e31958dd50cad74c832b01da3380626065a26cbc))
* **beads:** rename the store-pin env marker to HARNESS_BEADS_PIN ([f111b05](https://github.com/srobroek/harness-plugins/commit/f111b051e312b4fd6155486e45e145a9a199bc95))
* **beads:** use retired marker for opt-out ([7b31f27](https://github.com/srobroek/harness-plugins/commit/7b31f2702b245c5c40bcb4e791d5c426d6a77276))

## beads [0.9.0](https://github.com/srobroek/harness-plugins/compare/beads--v0.8.10...beads--v0.9.0) (2026-11-23)

### Features

* **beads:** add the pi extension with the shell, claim and evidence gates ([9a41e9f](https://github.com/srobroek/harness-plugins/commit/9a41e9f3c26cf95a31e8a3fa42753fae85cd65c1))

## beads [0.8.10](https://github.com/srobroek/harness-plugins/compare/beads--v0.8.9...beads--v0.8.10) (2026-11-22)

### Bug Fixes

* **beads:** gate gh api PR creation and read GH_REPO in the PR bead gate ([5d77809](https://github.com/srobroek/harness-plugins/commit/5d778092c66936634a907080cfa9b941d3cdff61)), closes [#99](https://github.com/srobroek/harness-plugins/issues/99) [#100](https://github.com/srobroek/harness-plugins/issues/100)

## beads [0.8.9](https://github.com/srobroek/harness-plugins/compare/beads--v0.8.8...beads--v0.8.9) (2026-11-22)

### Bug Fixes

* **beads:** a shell unset of the actor variable no longer escapes the actor gate ([#87](https://github.com/srobroek/harness-plugins/issues/87)) ([63068ec](https://github.com/srobroek/harness-plugins/commit/63068ec94d0d66daad129e8036e430fa6d7f8a30))

## beads [0.8.8](https://github.com/srobroek/harness-plugins/compare/beads--v0.8.7...beads--v0.8.8) (2026-11-22)

### Bug Fixes

* **beads:** refuse gh pr create forms the bead gate cannot read exactly ([600ee87](https://github.com/srobroek/harness-plugins/commit/600ee87fc0b3622d3e36c1aaa4ad18c8f99871e5)), closes [#66](https://github.com/srobroek/harness-plugins/issues/66)

## beads [0.8.7](https://github.com/srobroek/harness-plugins/compare/beads--v0.8.6...beads--v0.8.7) (2026-11-22)

### Bug Fixes

* **beads:** follow bd 1.3.1 ledger precedence for claim tracking ([#89](https://github.com/srobroek/harness-plugins/issues/89)) ([cbe4a76](https://github.com/srobroek/harness-plugins/commit/cbe4a76182c36d3b165e27ecbe311071a3068682))

## beads [0.8.6](https://github.com/srobroek/harness-plugins/compare/beads--v0.8.5...beads--v0.8.6) (2026-11-22)

### Bug Fixes

* **beads:** name the right ledger owner and qualify Dolt stale-skip advice ([#92](https://github.com/srobroek/harness-plugins/issues/92)) ([35ef5c8](https://github.com/srobroek/harness-plugins/commit/35ef5c8cba56ba394e49fd650085e7ca693c76d1))

## beads [0.8.5](https://github.com/srobroek/harness-plugins/compare/beads--v0.8.4...beads--v0.8.5) (2026-11-21)

### Bug Fixes

* **beads:** round 4 code-challenge fixes (uwg.6.12-6.16) ([149f996](https://github.com/srobroek/harness-plugins/commit/149f99603ba697b07a8593b694de2705288bf8ce))
* **code-challenge:** close dogfood friction in skill, schema and validation ([043a8b3](https://github.com/srobroek/harness-plugins/commit/043a8b39057ec8fca54d09adebb0532c2154e330))

## beads [0.8.4](https://github.com/srobroek/harness-plugins/compare/beads--v0.8.3...beads--v0.8.4) (2026-11-21)

### Bug Fixes

* **beads:** preflight PATH remedy, ledger-busy retry, real cwd symptom ([8305e1d](https://github.com/srobroek/harness-plugins/commit/8305e1d18fbb73c0da75e335fcc6a774dc92af1f))

## beads [0.8.3](https://github.com/srobroek/harness-plugins/compare/beads--v0.8.2...beads--v0.8.3) (2026-11-21)

## beads [0.8.2](https://github.com/srobroek/harness-plugins/compare/beads--v0.8.1...beads--v0.8.2) (2026-11-21)

### Bug Fixes

* **beads:** read body files and ANSI-C bodies in the PR bead gate ([e49e31e](https://github.com/srobroek/harness-plugins/commit/e49e31e73297ce5a2b7ee18b2df46410c521a7cc)), closes [srobroek/opencode-plugins#293](https://github.com/srobroek/opencode-plugins/issues/293)

## beads [0.8.1](https://github.com/srobroek/harness-plugins/compare/beads--v0.8.0...beads--v0.8.1) (2026-11-21)

### Bug Fixes

* **beads:** refuse issue writes into another repository's ledger the environment chose ([4f53846](https://github.com/srobroek/harness-plugins/commit/4f53846f279248a097bbb031eadd3cd2cda182a3))

## beads [0.8.0](https://github.com/srobroek/harness-plugins/compare/beads--v0.7.1...beads--v0.8.0) (2026-11-21)

### Features

* **autopilot:** autopilot_export_review for read-only reviewers ([353abe2](https://github.com/srobroek/harness-plugins/commit/353abe2355f824084499faebdb34734c3c40e26d))

## beads [0.7.1](https://github.com/srobroek/harness-plugins/compare/beads--v0.7.0...beads--v0.7.1) (2026-11-20)

### Bug Fixes

* **beads:** exempt main sessions from the actor advisory ([a1b92df](https://github.com/srobroek/harness-plugins/commit/a1b92df4c6dbd347c0d394c628f90058991ab486))

# Changelog

## Unreleased

### Features

* Add `options.store` for project-specific ledger paths, canonical shared write locks, and consistent `BEADS_DIR` on plugin commands.

## [0.7.0](https://github.com/srobroek/opencode-plugins/compare/beads--v0.6.0...beads--v0.7.0) (2026-11-20)


### Features

* plugin scan fixes, wider agent access and the plugin-audit plugin ([9c71525](https://github.com/srobroek/opencode-plugins/commit/9c7152559776aaf80cfed9626d78bafdd845fa9a))


### Bug Fixes

* **beads:** exempt orchestrator spawns from the FO-5 routing gate ([#263](https://github.com/srobroek/opencode-plugins/issues/263)) ([b294ea0](https://github.com/srobroek/opencode-plugins/commit/b294ea0e913a68d592fd7e039a82e8bb47d7a664))
* **beads:** give every subagent shell its actor with a fixed prefix ([#254](https://github.com/srobroek/opencode-plugins/issues/254)) ([a7dfc74](https://github.com/srobroek/opencode-plugins/commit/a7dfc7477645f4ec0f04bdd74c8dfcd73a74b757))
* **beads:** keep a failed subagent's claims so another agent cannot take the bead ([#262](https://github.com/srobroek/opencode-plugins/issues/262)) ([9688cfd](https://github.com/srobroek/opencode-plugins/commit/9688cfd0186beb5c36a4da614b426dfacda68a2c))
* **beads:** release a deleted subagent's claims when its parent cannot be resolved ([#266](https://github.com/srobroek/opencode-plugins/issues/266)) ([920d863](https://github.com/srobroek/opencode-plugins/commit/920d86364e04781a7fff1707c845e4d76ff523fd))
* **beads:** release a subagent's claims bd lists under its actor ([#268](https://github.com/srobroek/opencode-plugins/issues/268)) ([c2a3533](https://github.com/srobroek/opencode-plugins/commit/c2a3533e6ad594ba3f7effd75479d5491e1aca22))
* **beads:** resolve the store per session, not from the last repo used ([#264](https://github.com/srobroek/opencode-plugins/issues/264)) ([0bef7d6](https://github.com/srobroek/opencode-plugins/commit/0bef7d638b7f1a10329b8dfb13866a93b6586ab8))
* **beads:** scope the contention rule to store writes ([#276](https://github.com/srobroek/opencode-plugins/issues/276)) ([6c7b7af](https://github.com/srobroek/opencode-plugins/commit/6c7b7af6fffee2d60302556121f01d0e62fb852e))


### Documentation

* **beads:** describe execution_agent_type as any shipped step agent ([0e8747e](https://github.com/srobroek/opencode-plugins/commit/0e8747e79d69acc68036986f31c4d6ec618dced5))

## [0.6.0](https://github.com/srobroek/opencode-plugins/compare/beads--v0.5.2...beads--v0.6.0) (2026-11-19)


### Features

* beads, speckit and journeys in Claude Code; translated subagents instead of raw OpenCode agents ([e5fcc23](https://github.com/srobroek/opencode-plugins/commit/e5fcc2338e0846cbebc3370f65826cf2edf137bc))
* **beads:** plan cross-workstream dependencies as contract, stub and swap beads ([43f8af0](https://github.com/srobroek/opencode-plugins/commit/43f8af0730d6da2077e32d4174b9323d678ec9a7))
* **beads:** tell a forked session which claims the original holds ([d093dbe](https://github.com/srobroek/opencode-plugins/commit/d093dbeb758749262e8d3c8f08ac77d388857bc8))
* **modes:** debug, refactor and concept agents ([6369b8a](https://github.com/srobroek/opencode-plugins/commit/6369b8ae6c4ca35c664f094b60c28d356cc13298))


### Bug Fixes

* **beads:** admit subagent spawns without waiting on the ledger ([#194](https://github.com/srobroek/opencode-plugins/issues/194)) ([a1c7814](https://github.com/srobroek/opencode-plugins/commit/a1c78143cce37f8e9f96b8e004b2d6b9c756627d))
* **beads:** an older instance's shared state no longer crashes idle sessions ([b4efc89](https://github.com/srobroek/opencode-plugins/commit/b4efc895dc65e483bdf849523fc8b24eb2bc326c))
* **beads:** decide the actor gate on the parsed command, not re-joined argv ([#187](https://github.com/srobroek/opencode-plugins/issues/187)) ([9eaabde](https://github.com/srobroek/opencode-plugins/commit/9eaabde95f1dd57d0a650a8c6435455c004e28d2))
* **beads:** include delete and ignore steps in the binary-hook repair advisory ([4ee8798](https://github.com/srobroek/opencode-plugins/commit/4ee87982db3b4a0eee39f712c29d60fe10707e43))
* **beads:** keep process-global state and lock registries compatible across plugin versions ([#224](https://github.com/srobroek/opencode-plugins/issues/224)) ([8922608](https://github.com/srobroek/opencode-plugins/commit/892260873a5899c2ab24fffdbd7979ba0d24c426))
* **beads:** stale-import guidance says sync with Dolt, not commit JSONL ([#214](https://github.com/srobroek/opencode-plugins/issues/214)) ([3b264d9](https://github.com/srobroek/opencode-plugins/commit/3b264d9ab82376a3e761562636c9cad799599ccc))
* **beads:** track claims only when the ledger and outcome are certain ([#211](https://github.com/srobroek/opencode-plugins/issues/211)) ([9c35c16](https://github.com/srobroek/opencode-plugins/commit/9c35c16ec10eab256bf58cedd3393e47250de0ed))
* **beads:** track claims under any inherited ledger and warn on agent-run runner claims ([37e9525](https://github.com/srobroek/opencode-plugins/commit/37e95253db0ce6ef59feec799591e66e9bd71bdc))
* **beads:** wait for a busy ledger with backoff and say retry ([#186](https://github.com/srobroek/opencode-plugins/issues/186)) ([b2e02a9](https://github.com/srobroek/opencode-plugins/commit/b2e02a97afca90958b81e0c3a37ed5974e56afe6))
* **model-roles, beads:** a child's first idle with background work still running is not its end ([528943c](https://github.com/srobroek/opencode-plugins/commit/528943cb9186dfed871118c42a51529fac2c640b))


### Documentation

* **beads:** add hooks, sync and backup guidance to beads-setup ([e316c41](https://github.com/srobroek/opencode-plugins/commit/e316c411e3b8fa7fb1fd65818e7798b82e3cb3ff))
* **beads:** make beads-contention-retry and beads-setup pass the strict prose lint ([254253e](https://github.com/srobroek/opencode-plugins/commit/254253e4fca04ca8a40f6f316107c85af0c24a6b))
* **beads:** make the beads-guide pitfalls pass the strict prose lint ([2546404](https://github.com/srobroek/opencode-plugins/commit/25464047abb782ebfb827ea0c21346b269d658eb))

## [0.5.2](https://github.com/srobroek/opencode-plugins/compare/beads--v0.5.1...beads--v0.5.2) (2026-11-16)


### Bug Fixes

* **beads:** name the ledger in PR-link refusals, point cd refusals at workdir, warn on cross-repo bd create ([#180](https://github.com/srobroek/opencode-plugins/issues/180)) ([fae4ced](https://github.com/srobroek/opencode-plugins/commit/fae4cede5ac9af61d6261db4256f787fb1c7334e))


### Documentation

* **skills:** add a per-skill references/pitfalls.md standard and a check ([#178](https://github.com/srobroek/opencode-plugins/issues/178)) ([ff2489a](https://github.com/srobroek/opencode-plugins/commit/ff2489af6aab145e3a5e6be8462d390b43395ae7))

## [0.5.1](https://github.com/srobroek/opencode-plugins/compare/beads--v0.5.0...beads--v0.5.1) (2026-11-13)


### Bug Fixes

* **beads:** steer setup for ledgers outside the checkout ([a3e00df](https://github.com/srobroek/opencode-plugins/commit/a3e00dfaa7622a406e56ceeca1558670fe9168d4))

## [0.5.0](https://github.com/srobroek/opencode-plugins/compare/beads--v0.4.1...beads--v0.5.0) (2026-11-13)


### Features

* **beads:** support per-project ledger stores ([#149](https://github.com/srobroek/opencode-plugins/issues/149)) ([af200e8](https://github.com/srobroek/opencode-plugins/commit/af200e8726bf029069a17919ca9c38ec8cbd657c))

## [0.4.1](https://github.com/srobroek/opencode-plugins/compare/beads--v0.4.0...beads--v0.4.1) (2026-11-12)


### Bug Fixes

* **beads:** stand down while OpenCode's built-in goal drives a session ([81c7d74](https://github.com/srobroek/opencode-plugins/commit/81c7d742a9890510c7cfb42da90d3ff8b168f107))

## [0.4.0](https://github.com/srobroek/opencode-plugins/compare/beads--v0.3.0...beads--v0.4.0) (2026-11-12)


### Features

* **safety:** refuse direct 1Password reads and literal secrets in commands, pointing to fnox ([#131](https://github.com/srobroek/opencode-plugins/issues/131)) ([36cd391](https://github.com/srobroek/opencode-plugins/commit/36cd3912e954c1078b808802b069d7010d8f319f))

## [0.3.0](https://github.com/srobroek/opencode-plugins/compare/beads--v0.2.1...beads--v0.3.0) (2026-11-11)


### Features

* **agent-efficiency:** add lead routing, a foreground sleep guard and subagent scratch reminders ([#122](https://github.com/srobroek/opencode-plugins/issues/122)) ([34bdb2d](https://github.com/srobroek/opencode-plugins/commit/34bdb2d512109065956f88397bd2dc8e6e99ecd3))

## [0.2.1](https://github.com/srobroek/opencode-plugins/compare/beads--v0.2.0...beads--v0.2.1) (2026-10-27)


### Performance

* **beads:** add the prime text to compaction and generate requests ([477a5ea](https://github.com/srobroek/opencode-plugins/commit/477a5eaeb7dca69c44349769bc991ec2d53bfde4))

## [0.2.0](https://github.com/srobroek/opencode-plugins/compare/beads--v0.1.0...beads--v0.2.0) (2026-10-27)


### Features

* **agent-efficiency:** run bash tool calls as the built-in shell tool ([bdca7d7](https://github.com/srobroek/opencode-plugins/commit/bdca7d779c47d9cd2cdc6db8d8a8d5f78a3ba8cc))
* **beads:** bundle plugin and write-lock runner into dist, add adapter tests ([dc6bc02](https://github.com/srobroek/opencode-plugins/commit/dc6bc0204c04bc0be2d69b78f528129cf3f15965))
* **beads:** enforce FO-5 bead agent routing on subagent spawns ([7b515b8](https://github.com/srobroek/opencode-plugins/commit/7b515b8762ab398fcce1ee913ef0c985373ec194))
* **beads:** port beads shell gates and V2 adapter ([994f45d](https://github.com/srobroek/opencode-plugins/commit/994f45dbc4afdef572da35eec3b726bec1394c6e))
* **beads:** stop nudge, guarded claim release, lease heartbeat, session-start advisories and skills ([2ae103a](https://github.com/srobroek/opencode-plugins/commit/2ae103a473f57ae99d5d6f57abae984a69362946))
* **lib:** honour metadata opencode/autoinvoke in shipped SKILL.md files ([881e7df](https://github.com/srobroek/opencode-plugins/commit/881e7df220095d0155b07437e733fdb795d9279b))


### Bug Fixes

* **beads:** give the binary-hook git probe 5 s instead of 1 s ([01d034d](https://github.com/srobroek/opencode-plugins/commit/01d034d8eaec25ef4bb5540bcfc81dd3391db316))
* **beads:** guard bd subprocesses against lost exit events ([6ad305f](https://github.com/srobroek/opencode-plugins/commit/6ad305f388ea6120cee6039e40ddca99222b61f3))
* **lib:** accept numeric signal codes from @types/bun 1.4.4 ([a3d2e42](https://github.com/srobroek/opencode-plugins/commit/a3d2e4225211d1a288fa3fed561e1c9d8e696284))


### Performance

* **beads:** route the four listed Beads skills through one beads-guide listing entry ([c4de10c](https://github.com/srobroek/opencode-plugins/commit/c4de10c34fdaf09c503011895f8aef8994c32fe3))
* shorten skill descriptions and hide pure reference skills from the listing ([51841bd](https://github.com/srobroek/opencode-plugins/commit/51841bd68ae7fe809711430fe3430b75b63e81c0))


### Documentation

* **beads:** document gates, options and runner permissions ([5ce95d9](https://github.com/srobroek/opencode-plugins/commit/5ce95d9e9d9e91eec50705fa5b119b9462342b9b))
