---
description: Review a rendered surface with design-critic and a11y-auditor in parallel, then reconcile their verdicts
argument-hint: "<url-or-route> [changed paths] [--widths 1440,768,375]"
---

Review the rendered surface the user names at the end of this prompt. If the user gave no URL or route, ask for one.

1. Confirm the surface responds. When it needs a dev server, start it once as a background shell process and reuse it. Note the served URL.
2. Collect the brief: the URL, the changed paths the user gave (else none), the widths (default 1440, 768 and 375), and the project's token file paths.
3. Run `design_impeccable_scan` once on the URL or the changed paths. When it refuses or fails, record why and continue without detector output.
4. Launch `design-critic` and `a11y-auditor` together, each briefed with the URL, the changed paths, the widths, the token paths and the detector JSON. Set a model on each launch, from a different model family than the one that built the surface.
   - Under Kiro Crew, when the `workflow_run` tool is available, run the review as a Kiro Crew workflow instead of steps 4 and 5: read `../workflows/design-review.py` from this package, and call `workflow_run` with that text as `source`, `name: "design-review"` and `args`: `pkg_root` (this package's directory), `surfaces` (`[{url, changed_paths}]`), `widths`, `token_paths`, `detector_json`, `fix` as the JSON boolean `false` unless the user asked for fixes (a string is refused), `repo_dir`, and `models` with an explicit `strong`, `cheap` and a different-family `review` model. Report from its result, including each surface's `gaps`, `recheck` (`incomplete` means a judge or a measurement is missing) and the run's `fix` status with each `fix.batches` entry (one writer per UI unit, each defect under its own `D<n>` id; only `applied` means every id was fixed, and `partial`, `blocked`, `escalated`, `unknown`, `failed`, `not_run` and `no_changes` carry a `reason` naming the `open` ids, also listed in `fix.gaps`), then go to step 6.
   - Under Kiro Crew without `workflow_run` (`spawn_run` is in your tool list): make one `spawn_run` call with two `tasks`, each with its own `model`. Open each brief with `Act as the agent defined in <package>/agents/<name>.md`, where `<package>` is this package's install directory. Tell `design-critic` to also apply the Crew `design-critique` skill: its four categories and its NN/g 0-4 severity. The children drive the Crew `browser` tool. Their results arrive as completion events.
   - On standalone pi: one parallel pi-subagents launch with `async: true`. The children drive the package's Playwright browser, which pi starts only for background children.
5. When both reports are back, reconcile them: merge findings with one root cause, keep the accessibility verdict apart from the visual verdict, and mark each finding as measured by the child or unverified.
6. Report the served URL, both verdicts, and the merged findings worst first, each with its width and measured value. Do not edit files unless the user asks for fixes. Under Kiro Crew, a fix the user picks on a live preview can go through the Crew `design-tweak` app.

Surface and options:

$@
