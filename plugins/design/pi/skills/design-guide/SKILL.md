---
name: design-guide
description: "Use for UI: build or redesign, DESIGN.md, wireframes, prototypes, tokens, WCAG, motion, UX copy, UI review, UI claims."
---

# Design guide

This guide only routes. Before you answer or act, load the matching skill with the skill
tool, by id, in this same turn, and every other row the task spans. Answer from the loaded
skill, not from this table. When the work starts, builds or redesigns a UI, load
`impeccable` first: its steering applies before any other row. Then read
[references/impeccable-overrides.md](references/impeccable-overrides.md): where it and
`impeccable` disagree, the overrides win.

| Situation | Load skill |
| --- | --- |
| Start, build or redesign a UI, page or component; critique, audit, polish or animate one | `impeccable` |
| Write or lint a DESIGN.md, document the design | `design-md` |
| What tokens, scales and primitives does this project use; before UI work | `design-system-audit` |
| Wireframe, mockup, prototype or deck request: route to the right producer | `design-prototype` |
| Mock up a dialog or draw a wireframe as inline SVG (fenced `wireloom` block) | `wireloom` |
| Adding or changing animation: durations, easings, reduced motion | `motion-design` |
| Writing or reviewing UX copy: errors, empty states, CTAs, confirmations, onboarding | `ui-microcopy` |
| Review this UI: ARIA snapshot, computed styles, keyboard walk | `ui-review` |
| Is this accessible, check accessibility, WCAG 2.2 AA | `accessibility-audit` |
| Critiquing or building a rendered UI: generated-UI tells, missing interaction states | `design-no-slop` |
| Any claim about a rendered UI: cite ARIA, computed style or screenshot plus viewport | `design-evidence` |
| Styling a component or editing tokens | `design-token-discipline` |
| Passing component props or writing Storybook stories | `design-component-truth` |
| Before routing to an upstream design skill or CLI | `design-upstream-preflight` |

## Under Kiro Crew

When `spawn_run` is in your tool list you run under Kiro Crew, and pi's `subagent` launch
tool is blocked. Keep the rows above, and add the Crew guides:

| Situation | Crew guide |
| --- | --- |
| The order of a UI task: mockups before code, build, evidence, a new-user review | `frontend-design-workflow` skill |
| A heuristic critique report: four categories, NN/g 0-4 severity | `design-critique` skill; `accessibility-audit` still measures WCAG |
| A small visual change the user points at on a live preview | `design-tweak` app |
| Launch `design-critic`, `a11y-auditor` or `ui-implementer` | `spawn_run` with a `model` per task, or `workflow_run` of a saved `design-review` workflow |
| A UI/UX lead that owns a multi-part UI task | one conductor work item seeded with `ui-ux-specialist.md`; it dispatches its children as work items seeded with `design-critic.md`, `a11y-auditor.md` or `ui-implementer.md` |

Crew does not know the package's agents by name. Open each brief with `Act as the agent
defined in <package>/agents/<name>.md`, where `<package>` is this package's install directory.
Set a full model id on every task and seed, and run `design-critic` and `a11y-auditor` on
another model family than the one that built the UI. The agent file's tool limits do not
carry over, so state them in the brief (critics and auditors read only, and start no child
agent). Without `spawn_run`, keep the pi `subagent` route.
