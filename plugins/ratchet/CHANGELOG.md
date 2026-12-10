## ratchet [1.5.4](https://github.com/srobroek/harness-plugins/compare/ratchet--v1.5.3...ratchet--v1.5.4) (2026-12-10)

### Bug Fixes

* restore standalone pi-subagents support and drop Kiro Crew routes ([#477](https://github.com/srobroek/harness-plugins/issues/477)) ([33119e2](https://github.com/srobroek/harness-plugins/commit/33119e24b981fd3b9cc4cef51457b5d18568cc94)), references [#453](https://github.com/srobroek/harness-plugins/issues/453) [#454](https://github.com/srobroek/harness-plugins/issues/454) [414-#418](https://github.com/414-/issues/418) [#425](https://github.com/srobroek/harness-plugins/issues/425) [#434](https://github.com/srobroek/harness-plugins/issues/434) [#435](https://github.com/srobroek/harness-plugins/issues/435) [437-#446](https://github.com/437-/issues/446) [#450](https://github.com/srobroek/harness-plugins/issues/450) [#456](https://github.com/srobroek/harness-plugins/issues/456) [#459](https://github.com/srobroek/harness-plugins/issues/459) [#417](https://github.com/srobroek/harness-plugins/issues/417) [#422](https://github.com/srobroek/harness-plugins/issues/422) [#423](https://github.com/srobroek/harness-plugins/issues/423) [#412](https://github.com/srobroek/harness-plugins/issues/412) [#424](https://github.com/srobroek/harness-plugins/issues/424) [#421](https://github.com/srobroek/harness-plugins/issues/421) [#462](https://github.com/srobroek/harness-plugins/issues/462)

## ratchet [1.5.3](https://github.com/srobroek/harness-plugins/compare/ratchet--v1.5.2...ratchet--v1.5.3) (2026-12-08)

### Bug Fixes

* **ratchet,whats-new:** name spawn_run in the cap rule; whats-new caller saves the reply ([2188405](https://github.com/srobroek/harness-plugins/commit/218840565b9d7cbdec31846866d452d8652e85ee)), closes [#441](https://github.com/srobroek/harness-plugins/issues/441)

## ratchet [1.5.2](https://github.com/srobroek/harness-plugins/compare/ratchet--v1.5.1...ratchet--v1.5.2) (2026-12-08)

### Bug Fixes

* **ratchet:** make the pi dialog the default approval channel ([f59ca81](https://github.com/srobroek/harness-plugins/commit/f59ca81b0979ffe58ba826ccf289bae17a1b07a0))

## ratchet [1.5.1](https://github.com/srobroek/harness-plugins/compare/ratchet--v1.5.0...ratchet--v1.5.1) (2026-12-07)

### Bug Fixes

* whats-new skill-keyed gate, ratchet blocks Crew children under max_usd ([0976b42](https://github.com/srobroek/harness-plugins/commit/0976b42d0fb3a2e007be1ddb7b179a578dac0733))

## ratchet [1.5.0](https://github.com/srobroek/harness-plugins/compare/ratchet--v1.4.4...ratchet--v1.5.0) (2026-12-07)

### Features

* **ratchet,modes:** tools for hosts without slash commands ([#413](https://github.com/srobroek/harness-plugins/issues/413)) ([64c4c76](https://github.com/srobroek/harness-plugins/commit/64c4c76ca9ad9633b5d058b5a3618c037f7e3b2b))

## ratchet [1.4.4](https://github.com/srobroek/harness-plugins/compare/ratchet--v1.4.3...ratchet--v1.4.4) (2026-12-07)

### Bug Fixes

* **ratchet:** close 726b.1 and 726b.2 (NUL validation, decimal-tie and abort tests) ([60c3409](https://github.com/srobroek/harness-plugins/commit/60c340943c084279c7057cd9b77869390b8fa99b))

## ratchet [1.4.3](https://github.com/srobroek/harness-plugins/compare/ratchet--v1.4.2...ratchet--v1.4.3) (2026-12-05)

### Bug Fixes

* review follow-ups from the sweep PRs (speckit-beads, ratchet, code-challenge, docs, tests) ([#385](https://github.com/srobroek/harness-plugins/issues/385)) ([4fa9eb6](https://github.com/srobroek/harness-plugins/commit/4fa9eb6570bccea9d0dfae1a7b4af4922b5876b5))

## ratchet [1.4.2](https://github.com/srobroek/harness-plugins/compare/ratchet--v1.4.1...ratchet--v1.4.2) (2026-12-05)

### Bug Fixes

* **ratchet:** code-challenge sweep group 1 ([#355](https://github.com/srobroek/harness-plugins/issues/355)) ([8b2f79f](https://github.com/srobroek/harness-plugins/commit/8b2f79f9316535e1c465d16ab4f5c89b7f25f595))

## ratchet [1.4.1](https://github.com/srobroek/harness-plugins/compare/ratchet--v1.4.0...ratchet--v1.4.1) (2026-12-05)

### Bug Fixes

* **ratchet:** /ratchet finish cancels an open approval question ([8eadfa3](https://github.com/srobroek/harness-plugins/commit/8eadfa3f001d3bba440b80d0285b2698ff38db09))
* **ratchet:** a regression is always tested on its measured spread ([4160e18](https://github.com/srobroek/harness-plugins/commit/4160e189e213dfcc7a814c4e9840502e4b5126da)), closes [#317](https://github.com/srobroek/harness-plugins/issues/317)
* **ratchet:** a retry pushes the pinned commit again instead of probing the remote ([665db71](https://github.com/srobroek/harness-plugins/commit/665db710afc277a76c01fc051383884e9ef02f6a)), closes [#317](https://github.com/srobroek/harness-plugins/issues/317)
* **ratchet:** an inconclusive frontier round is no failed attempt ([81a4a26](https://github.com/srobroek/harness-plugins/commit/81a4a26544a8800a40097f7e925f8128148e4c94))
* **ratchet:** check the push endpoint before skipping a push; tighten rounding ([8e5bf89](https://github.com/srobroek/harness-plugins/commit/8e5bf8989521fc7d18cd0f3e42ccdebad5127fcb)), closes [#317](https://github.com/srobroek/harness-plugins/issues/317)
* **ratchet:** dismiss every approval dialog on abort ([490cd59](https://github.com/srobroek/harness-plugins/commit/490cd59820d5e5803d3b9a6a75f1892a1983d6f2))
* **ratchet:** keep measured variance; check the remote before skipping a push ([0c975a0](https://github.com/srobroek/harness-plugins/commit/0c975a078a11f0c299d18a8ffb85ba60589319c9)), closes [#317](https://github.com/srobroek/harness-plugins/issues/317) [#13](https://github.com/srobroek/harness-plugins/issues/13)
* **ratchet:** prune settled publishers; one Inbox version in the README ([c43aa25](https://github.com/srobroek/harness-plugins/commit/c43aa2535925f7eda0c757733812423db869c740))
* **ratchet:** report an untested branch tip, use the comparison scale, narrow the ssh port exemption ([ec600bf](https://github.com/srobroek/harness-plugins/commit/ec600bf63f0c3a7ccf0fba7051745ce718b34e33))
* **ratchet:** resume the pull request after a recorded push; say what an interruption left ([0e09f07](https://github.com/srobroek/harness-plugins/commit/0e09f0779b60579542eb3216fd5b9595aa64d66e))
* **ratchet:** treat a spread within rounding as no spread ([bf00b68](https://github.com/srobroek/harness-plugins/commit/bf00b68ba0c1b12ba911a8ffecbd981ea91a7991))

## ratchet [1.4.0](https://github.com/srobroek/harness-plugins/compare/ratchet--v1.3.0...ratchet--v1.4.0) (2026-12-05)

### Features

* **ratchet:** frontier policy in the pi plugin ([223a1a8](https://github.com/srobroek/harness-plugins/commit/223a1a85088951f612a8b911a2be81299cb843dd))
* **ratchet:** wire the frontier policy into the pi controller (wip, tests and docs follow) ([cebf494](https://github.com/srobroek/harness-plugins/commit/cebf494db048a55ff253042a1c5fad966c90c67c))

### Bug Fixes

* **ratchet:** a cancel withdraws the saved pick; abort dismisses the pick dialog ([8cd4efe](https://github.com/srobroek/harness-plugins/commit/8cd4efe91a56397b68696b626574a9cf469953cf))
* **ratchet:** carry cancellation across the frontier pick and clean up a failed pick ([1d72971](https://github.com/srobroek/harness-plugins/commit/1d72971fcc7b1b2348331df76c8ea522043fd01e))
* **ratchet:** check the abort signal around the frontier pick before publishing ([fb3665d](https://github.com/srobroek/harness-plugins/commit/fb3665d8afd85b6a17af8c786b97dbc162e2a8f9))
* **ratchet:** cover the frontier publish path in the live-publisher set ([ac6d413](https://github.com/srobroek/harness-plugins/commit/ac6d4139d6659ea448776dc9d9a1aec937815ea4))
* **ratchet:** frontier re-measurement, pick, publish and ref-sync fixes from review round 2 ([aed8ae2](https://github.com/srobroek/harness-plugins/commit/aed8ae29996bbc7c74c0f89c80717da89be92924))
* **ratchet:** measure a stale parent afresh and label stale members (review round 4) ([49a0eb2](https://github.com/srobroek/harness-plugins/commit/49a0eb2ba08dfd8dfd5fdfff447829a5eafe3b2b))
* **ratchet:** one cleanup clears the pick and the publish marker on every pre-push exit ([5ad0b49](https://github.com/srobroek/harness-plugins/commit/5ad0b498c96733bfc3fdd36367b950f4348e9cbf))
* **ratchet:** own member refs, structured pick, validated re-measure, deferred finish pick ([edb9202](https://github.com/srobroek/harness-plugins/commit/edb9202458b9a276398f9a3648f448ea5f44d879))
* **ratchet:** persist a cancelled deferred finish and carry its signal to the pick and push ([c82e9a9](https://github.com/srobroek/harness-plugins/commit/c82e9a9f7b5c5bf353cc89c5a43f37e7bffd179d))
* **ratchet:** record the push before report writes and revoke the pick atomically ([58c121d](https://github.com/srobroek/harness-plugins/commit/58c121d51bf717d61a3281847f39790abcd4cfbe))
* **ratchet:** stale frontier members, baseline self-contrast, refs wording (review round 3) ([b5d8df8](https://github.com/srobroek/harness-plugins/commit/b5d8df8c95ef9ed9839db6f1fa5b7dc79d7c4b67))

## ratchet [1.3.0](https://github.com/srobroek/harness-plugins/compare/ratchet--v1.2.0...ratchet--v1.3.0) (2026-12-04)

### Features

* **ratchet:** finish — pull request, finalize, final holdout, LLM-flow and search examples ([d6f1ffd](https://github.com/srobroek/harness-plugins/commit/d6f1ffd5f318e92f77ecdf29b3f3ad2b173e496c))

### Bug Fixes

* **ratchet:** bind the forge host and the measured commit when finishing ([21cf65a](https://github.com/srobroek/harness-plugins/commit/21cf65afcc7765caab92bf83a545f247f8e4fa3f))
* **ratchet:** keep spend accounting active until publication settles ([83e2c12](https://github.com/srobroek/harness-plugins/commit/83e2c12f073159875923186725a8a5f1f629a277))
* **ratchet:** keep the branch gates and the finish holdout data in the run directory ([c96dc7e](https://github.com/srobroek/harness-plugins/commit/c96dc7ef8248abd22fb071b79cb34dae5097b048))
* **ratchet:** keep the unmeasured-spend warning in the finish report ([308fd3c](https://github.com/srobroek/harness-plugins/commit/308fd3c3bada91b71bf8a86055b625c0e8f07e8c))
* **ratchet:** pin the finish destination, recheck the approved setup, validate the holdout and publish once ([c1093e6](https://github.com/srobroek/harness-plugins/commit/c1093e618d5837908ef6102140502d67e497d8d1))
* **ratchet:** refuse run replacement while a publication is live, stop every publisher at shutdown, correct the interruption advice ([838a6e7](https://github.com/srobroek/harness-plugins/commit/838a6e76c90f72350b3e76bcdd2b9bab80f0042d))
* **ratchet:** refuse several push destinations, recheck approval before pushing, require holdout intervals, report regressions, correct the manual ([3d33a89](https://github.com/srobroek/harness-plugins/commit/3d33a89ec491b14f2ea877ffcf25d8c61a91f898))
* **ratchet:** stop deferred publication on reload, charge gate turns, persist pending analyzer receipts ([e67ecaa](https://github.com/srobroek/harness-plugins/commit/e67ecaae32ff80ebb9cd29d22c9c48d8e0b10f9c))

## ratchet [1.2.0](https://github.com/srobroek/harness-plugins/compare/ratchet--v1.1.0...ratchet--v1.2.0) (2026-12-04)

### Features

* **ratchet:** Inbox approvals ([dd0bd22](https://github.com/srobroek/harness-plugins/commit/dd0bd22efc9e90542b0e76cd7eae5f404b9e2c6a))

### Bug Fixes

* **ratchet:** accept an Inbox answer sent before the thread was archived, honour cancellation in the dialog fallback, bound polling by the time left ([862405d](https://github.com/srobroek/harness-plugins/commit/862405d879e3c196005db8c2c97bb493d8b14035))
* **ratchet:** ignore a late Inbox approval for a finished run ([aa8b1e5](https://github.com/srobroek/harness-plugins/commit/aa8b1e52292d2d9b63ed06447995d7d118da4762))
* **ratchet:** merge feat/ratchet-pi into the Inbox channel ([95d1d4a](https://github.com/srobroek/harness-plugins/commit/95d1d4aaf3dae2675ed3af002152c240550c7415))
* **ratchet:** merge feat/ratchet-pi lint fix into the Inbox channel ([807e586](https://github.com/srobroek/harness-plugins/commit/807e58640a5697a30912eed4f5e21e74b1bdf363))
* **ratchet:** read real Inbox 0.29.17 answers, bind them to one fresh attempt, and record the approval channel ([2f8ae36](https://github.com/srobroek/harness-plugins/commit/2f8ae36228cfad37584597604a8a325fac27d131)), closes [#291](https://github.com/srobroek/harness-plugins/issues/291)
* **ratchet:** refuse to spawn plannotator in tests and cover the real 0.29.17 record shape ([cd7b6e4](https://github.com/srobroek/harness-plugins/commit/cd7b6e40fb3749e470aea71effa56ae53365a99d))
* **ratchet:** resolve the pi merge conflict in the pilot and approve tools ([181ab50](https://github.com/srobroek/harness-plugins/commit/181ab504e6cd13a50a6072598ca627ddfbd16b94))
* **ratchet:** write the fake plannotator with writeExecutable ([f996e59](https://github.com/srobroek/harness-plugins/commit/f996e598eb91d3792ebe7aca87ae10f349e9cd07))

## ratchet [1.1.0](https://github.com/srobroek/harness-plugins/compare/ratchet--v1.0.0...ratchet--v1.1.0) (2026-12-04)

### Features

* **ratchet:** approvals, pilot, loop driver helpers and gate input ([7c9e254](https://github.com/srobroek/harness-plugins/commit/7c9e25427df86238bf7a3fa73b84def5b02db4e8))
* **ratchet:** pi plugin with the linear policy: tools, loop driver, controller, skill and toy end-to-end test ([b9516dc](https://github.com/srobroek/harness-plugins/commit/b9516dc6371bd6e0cc8f7394dc309c8e00cece1b))

### Bug Fixes

* **ratchet:** bind approval to checked-out inputs, keep a spend ledger, gate on runner traces and keep wakes until delivered ([72f3ed8](https://github.com/srobroek/harness-plugins/commit/72f3ed8f63d9a48b3006f2119a3d4a2c848c8eae))
* **ratchet:** bind approvals to the baseline, cap the pilot, ledger analyzer turns, mark resumed blocks unpaired, send wakes when idle ([129ebbc](https://github.com/srobroek/harness-plugins/commit/129ebbc3578e3fb2bac0638cedb38e03579d8e0c))
* **ratchet:** block launches beside a capped init, top-level actions only, latest run decides, charge script workflows ([36ed0e6](https://github.com/srobroek/harness-plugins/commit/36ed0e60afcb88ca2d17b0659586d163b4b48249))
* **ratchet:** block subagents under a spend cap instead of measuring child spend ([b9f04bc](https://github.com/srobroek/harness-plugins/commit/b9f04bc4063e3a5e60f1037954ead0c292b62213))
* **ratchet:** charge analyzer spend before launches, refuse missing metric values and out-of-scope commits ([4506bb0](https://github.com/srobroek/harness-plugins/commit/4506bb05568f94734c44c209b0caa65dd5c73e15))
* **ratchet:** charge background analyzers and refuse measurements while one is outstanding ([15cabde](https://github.com/srobroek/harness-plugins/commit/15cabde9a6043b2bf3d80d1fae9b5af937a1d035))
* **ratchet:** charge companion subagent cost, name the variant on metric retries, record committed diff files ([be5b6f7](https://github.com/srobroek/harness-plugins/commit/be5b6f77509264af0edbae39145fd6b23f39684d))
* **ratchet:** classify analyzer launches by input and charge only provably whole-run spend under a cap ([745d7e0](https://github.com/srobroek/harness-plugins/commit/745d7e03accd562ccd42cf3276e9f1f0ec088d0d))
* **ratchet:** fail closed on unmeasurable analyzer spend ([27c4fef](https://github.com/srobroek/harness-plugins/commit/27c4fef8af6efeb61744f2257d46c7458f22552f))
* **ratchet:** follow the engine's required splits and joint-power MDE API ([bad593c](https://github.com/srobroek/harness-plugins/commit/bad593ce214f8bd47ced3cb58aa24679294757a5))
* **ratchet:** give pilot and the gate input the required comparison scale ([a97d5a1](https://github.com/srobroek/harness-plugins/commit/a97d5a1ac2e3f780b3938b1c964665cb6ba5127f))
* **ratchet:** hold approval in memory, keep retry arms, enforce caps in the worker ([66085cf](https://github.com/srobroek/harness-plugins/commit/66085cfb711faa19e25d4d63876457a443d68395))
* **ratchet:** keep all run data in the run directory under the git common dir, guard it, freeze its config by hash ([e2b68ba](https://github.com/srobroek/harness-plugins/commit/e2b68ba35cb89300f0cceeb43d27706456e8234b))
* **ratchet:** organize imports for lint ([5589eed](https://github.com/srobroek/harness-plugins/commit/5589eed20e140777d748ad5cdfa14a0dcfab39f7))
* **ratchet:** pass the measurement scale to paired comparisons ([9033547](https://github.com/srobroek/harness-plugins/commit/90335476c6ae84dd7a763030186dba6ee960ce8e))
* **ratchet:** rebuild generated output after merging main ([e5dd70f](https://github.com/srobroek/harness-plugins/commit/e5dd70f32a1d1987198d77783ab1089a817214bb))
* **ratchet:** rebuild generated output after merging the runner ([e772980](https://github.com/srobroek/harness-plugins/commit/e7729801a4a9fbd262e80fef092d6d3e9c121af3))
* **ratchet:** rebuild generated output after merging the runner ([b43147b](https://github.com/srobroek/harness-plugins/commit/b43147b377fbeddb03e00c81dfc5baf5f7982dee))
* **ratchet:** reload selects the latest run on the current session branch, management calls are never charged ([a11110f](https://github.com/srobroek/harness-plugins/commit/a11110f141fba654f788ee288508dfb5fd8730ae))
* **ratchet:** run arms pinned to commits in the run worktree ([a637cef](https://github.com/srobroek/harness-plugins/commit/a637cef9965cd944384f011421910e672ad95491))
* **ratchet:** sort test imports ([dcaa959](https://github.com/srobroek/harness-plugins/commit/dcaa95901e45fcc5d81d4e01b54f30807f905c77))
* **ratchet:** tell the agent where git works for the harness ([23e29d0](https://github.com/srobroek/harness-plugins/commit/23e29d03822b0bf7403de714100e124d8d3e3d27))
* **ratchet:** write the test hook with the executable fixture ([11ff244](https://github.com/srobroek/harness-plugins/commit/11ff244e5271abf3e1a89a8b16f62f1217ae53f9))

## ratchet 1.0.0 (2026-12-04)

### Features

* **ratchet:** engine guard budgets and the ratchet policy ([8c00c6f](https://github.com/srobroek/harness-plugins/commit/8c00c6fa932160b6f9e99819b0d287b68ab17d56))
* **ratchet:** engine rigor presets, stop rules and spend pricing ([9b440fb](https://github.com/srobroek/harness-plugins/commit/9b440fbcde406d90259651e8c22d45b0e2580529))
* **ratchet:** engine rows, error rows and per-case means ([190e547](https://github.com/srobroek/harness-plugins/commit/190e5478918a4e519e4bb641b00a0ab68943e798))
* **ratchet:** engine t and Welch intervals, one-sided tests, Holm and MDE ([4cd1dca](https://github.com/srobroek/harness-plugins/commit/4cd1dca9615070650b12ba57db7837ae54a15523))
* **ratchet:** frontier policy engine ([df2c1f6](https://github.com/srobroek/harness-plugins/commit/df2c1f6527881b0b807e87a481e67151615f3b75))
* **ratchet:** runner and workspace ([05b8161](https://github.com/srobroek/harness-plugins/commit/05b816171aa6f6acbf9e07737603102cc83695b4))
* **ratchet:** scaffold the pi-only package ([c80f590](https://github.com/srobroek/harness-plugins/commit/c80f5909872154996c58feb605534eca06a0903a))

### Bug Fixes

* **ratchet:** bind destructive ops to the run worktree and pin every named commit ([a16c8cb](https://github.com/srobroek/harness-plugins/commit/a16c8cb9e8245b3e3fc635b6e3e9e3ff408b9fca))
* **ratchet:** break crowding and knee ties by exact rational comparison, not a ULP tolerance ([69859ba](https://github.com/srobroek/harness-plugins/commit/69859ba13556e5c5caa1207d32193a1a4df4e978))
* **ratchet:** close the engine review findings ([20ed4b3](https://github.com/srobroek/harness-plugins/commit/20ed4b394b4ba5b0593762c7710c2766d295fb64))
* **ratchet:** compare budgets, minimum effects and caps with a 4 ULP tolerance, and redact target reasons from train data ([8aa45c3](https://github.com/srobroek/harness-plugins/commit/8aa45c3badfc554ab79bb56db2eebc8ba1ec690e))
* **ratchet:** compare exact differences, refuse empty guard evidence, redact from train data ([499f281](https://github.com/srobroek/harness-plugins/commit/499f2815987c1f5766331a0c0d6c8129df6cc651))
* **ratchet:** disarm the execution deadline when the shell exits ([d6951c2](https://github.com/srobroek/harness-plugins/commit/d6951c2575a12796222608c3355e860058cae921))
* **ratchet:** exclusive run directories, path-component isInside, attempt-marker teardown ([841065e](https://github.com/srobroek/harness-plugins/commit/841065e5195e13ab5e86f072ff4f34301f036609))
* **ratchet:** explicit bandit RNG state, overflow-safe crowding and knee, sharper eviction fixtures ([f93cfa9](https://github.com/srobroek/harness-plugins/commit/f93cfa942cf7f0758032a81d05445f124d456822))
* **ratchet:** fresh output per execution, commit-pinned arms, verified worktree, safe diffs and hashes ([01e339f](https://github.com/srobroek/harness-plugins/commit/01e339f35781fd168ab82e054c3d68681d99b875))
* **ratchet:** give the submodule test commit an identity so it passes without git config ([7e826fe](https://github.com/srobroek/harness-plugins/commit/7e826fe7a072ba3ae0060792af651a745fed36bd))
* **ratchet:** group arms by worktree root and refuse in-tree symlinked run dirs ([b893ba6](https://github.com/srobroek/harness-plugins/commit/b893ba6f20566deb044933b2e5d0fd2fc410da61))
* **ratchet:** guard runDir against the git worktree root; resume from the recorded root ([3a38154](https://github.com/srobroek/harness-plugins/commit/3a381544e7bcb9dd23f6b93486f2ad5c83b2189a))
* **ratchet:** keep run data in the git common dir, outside every measured tree, and refuse while a harness group is live ([22a53d4](https://github.com/srobroek/harness-plugins/commit/22a53d400671d3512fb73d3730c7dda2bcd729b5))
* **ratchet:** lock pinned worktrees, clean checkouts, stage remeasurements, record traces ([ec8a692](https://github.com/srobroek/harness-plugins/commit/ec8a6927134d60c17dd266eea049c067e29ac0fc))
* **ratchet:** make gate numerics order-independent and scale-safe ([3c7b238](https://github.com/srobroek/harness-plugins/commit/3c7b2387380ae674aba8e091bad74060e197eb02))
* **ratchet:** make Welch MDE conservative, drop noncentralTCdf, redact split no_change ([9e5fa4e](https://github.com/srobroek/harness-plugins/commit/9e5fa4ecf80246d3c15da593f3bd2bf4d99f0dfa))
* **ratchet:** mark the restored directory mode in the workspace test ([a8135d0](https://github.com/srobroek/harness-plugins/commit/a8135d0f7650ad43a9e92c053c5c1ee34da873e1))
* **ratchet:** oldest tied extreme, direct knee deficit, frontier redaction ([3fac68d](https://github.com/srobroek/harness-plugins/commit/3fac68df35ea32d37b795d7cb789820bc139f651))
* **ratchet:** order the imports of the policy test ([733509f](https://github.com/srobroek/harness-plugins/commit/733509f6969c9cb566ad6ec80bc95604498a49fb))
* **ratchet:** publish staged measurements as a committed generation, hold the worktree lease through release, refuse nested worktrees and submodules ([5069e21](https://github.com/srobroek/harness-plugins/commit/5069e21033d0c24bd9101a6eac4fb088a8864d71))
* **ratchet:** record in-flight harnesses and reap them before checkout, scan retained attempts for traces, journal paired row updates ([2602a59](https://github.com/srobroek/harness-plugins/commit/2602a59ef2b9267f9fb048cc2f8d1a92dff1c71a))
* **ratchet:** refuse a worktree that a descendant holds, fail closed on the process record, never stage .ratchet, refuse sparse checkouts ([7746524](https://github.com/srobroek/harness-plugins/commit/774652414f3f1be54a1e644a9086d2b2b9efcb56))
* **ratchet:** refuse any nested .git and promote staged slots only ([e5e6cc3](https://github.com/srobroek/harness-plugins/commit/e5e6cc3a2deb5f3273602d85e9bc2efaf5488ba0))
* **ratchet:** rename a promoted stage out of the replay path, draw attempt ids per run, judge staged retries with live trace findings ([aebb6c1](https://github.com/srobroek/harness-plugins/commit/aebb6c124d1b0d81dfcf73d9f2f0cf7265946602))
* **ratchet:** require the measurement scale on every comparison, share the threshold rule with the pilot, redact guard refusals from train data ([eb73824](https://github.com/srobroek/harness-plugins/commit/eb73824ffb7254233503cd149b625a65d2aff869))
* **ratchet:** run fake harness via sh and regenerate project plugin table copies ([3ae2984](https://github.com/srobroek/harness-plugins/commit/3ae29849c8e69d0919c74c62ef87abf5f93303ac))
* **ratchet:** scale the rounding tolerance with the original measurements ([386cb8a](https://github.com/srobroek/harness-plugins/commit/386cb8a599ff65583ca97bf9532988807358299c))
* **ratchet:** sort runner imports ([25df41d](https://github.com/srobroek/harness-plugins/commit/25df41dfadf7bf4aaa01f7e6ec8fd1c395a65c2e))
* **ratchet:** sort the power test imports ([b6a7c70](https://github.com/srobroek/harness-plugins/commit/b6a7c7032b4bc397ef07b0987989cc5128b47b3c))
* **ratchet:** stable power, refuse empty comparisons, scale-free MDE ([22deada](https://github.com/srobroek/harness-plugins/commit/22deadaa379a01eac15f895cc08325cfc24b6272))
* **ratchet:** stop git discovery from RATCHET_OUT before the main .git ([ab156e8](https://github.com/srobroek/harness-plugins/commit/ab156e8cb2672429c28aae8abd2aa9455483422a))
* **ratchet:** subtract before scaling and evict among extremes beyond the cap ([7d68bd9](https://github.com/srobroek/harness-plugins/commit/7d68bd946f3ef386db6b5ae191d93bdc07956e3d))
* **ratchet:** sum crowding and knee terms in a canonical order ([cc31ba3](https://github.com/srobroek/harness-plugins/commit/cc31ba3db6609656a6f8f184f8d977c8f0c218e7))
* **ratchet:** sum spend unrounded, align mdeJoint zero-noise threshold, derive guard redaction from train data ([4125c1d](https://github.com/srobroek/harness-plugins/commit/4125c1df3079ba30647fb40962b7a63922f0f82e))
* **ratchet:** treat crowding scores within rounding as tied ([831179d](https://github.com/srobroek/harness-plugins/commit/831179d8a2159c41bfbbc26f30cf13cc56665cea))
