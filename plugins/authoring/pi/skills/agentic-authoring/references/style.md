# Writing style

The style for every agentic file, with an example per point, and the vendor guidance it rests on.
The `authoring_lint` warnings (emphasis, hedge, model-name) cover the mechanical part; the rest takes judgment.

## A normal tone

Current models follow plain instructions closely. Capitals and `CRITICAL`, `IMPORTANT` or `MUST`
markers once made weaker models pay attention. Now they make models overtrigger, and the marked
rule wins over context it was never meant to beat.

> Push to a feature branch. Changes reach main through a merged pull request.

## The reason, in one clause

Give the reason when the model cannot infer it, and keep it to one clause. A reason lets the model
apply the rule to cases the text does not list. An argument for the rule costs tokens on every load
and gives the model nothing to act on.

> Run `bun run build` before committing, because CI rejects stale generated files.

Leave the reason out when the rule carries it already ("Quote paths that contain spaces").

## Guidance, with scripts for the deterministic part

Describe the goal, the constraints and what done looks like, and let the model plan the steps.
Step-by-step recipes overconstrain current models and go stale. A script or a tool does each
deterministic step, such as parsing, counting, validating or rendering. The text says when to run
it and what its output means.

> Bring the inventory up to date with the plugin sources. The build (`bun run build`) regenerates
> it. Review the diff it leaves, and keep hand edits out of the generated files.

## No verification nagging

Current models check their own work. "Verify your work", "always run the tests", "double-check
before you answer" and "use a subagent to verify" make them over-verify, which costs time and tokens
and adds nothing. State what counts as done instead.

> The change is done when the new test passes and `bun run check` is clean.

## Decision boundaries

Name what the model may do without asking and what needs approval. A blanket "always ask" makes a
cautious model stop on safe work; no boundary at all lets a bold one go too far.

> The local tests use disposable fixtures and touch nothing outside the worktree: run them, and fix
> failures the change caused, without asking. Ask before a push, a release, or a write outside the worktree.

## Positive examples

Show the form you want. A list of things to avoid puts each of them in the model's context and
leaves the wanted form to guesswork.

> Name a branch `<type>/<topic>`, for example `fix/auth-refresh`.

## Short descriptions that say when

A description sits in every request, and models load whatever a broad description matches. Say
what the item does and when to use it, at the narrowest trigger that is still right.

> Create and validate Postgres schema migrations. Use when adding or changing a migration, or reviewing its rollout.

## Conditions instead of hedges

A hedge ("should", "might", "consider") leaves the decision to the model without saying what decides
it. Name the condition.

> Split the module when it passes 400 lines.

## Tiers and capabilities instead of model names

Model names go stale and do not travel between harnesses. Name a model-roles tier (`cheap`,
`standard`, `strong`, `reviewer`, `orchestrate`) or the capability the work needs.

## Stable text first

Providers cache the prompt prefix. Keep the system prompt, steering and tool definitions stable
between requests. Put changing state in messages or tool results, and stable reference material
ahead of task detail.

## Sources

- Anthropic, Prompting best practices. Say what to do instead of what not to do, and give the
  motivation behind an instruction. Soften aggressive language, which now causes overtriggering.
  <https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/claude-prompting-best-practices>
- Anthropic, the prompting guide for its current flagship model. The model verifies and fixes its
  own work unprompted. Verification and re-check instructions cause over-verification. A narrow
  task needs its scope stated.
  <https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompting-claude-opus-5>
- OpenAI, Rethinking skills and prompts. Skill descriptions stay short and say when to use the
  skill. Detail loads progressively, and guidance replaces itineraries. Blanket instructions to
  test or to read docs go, and boundaries say what may proceed.
  <https://developers.openai.com/blog/rethinking-skills-and-prompts-for-gpt-6-astra>
- OpenAI, the model guide for its current model family. Prompts, skills and repository
  instructions agree on what to deliver and what counts as done. They set the actions that may
  proceed apart from those that need approval. Stable content comes first for prompt caching.
  <https://openai.com/index/practical-guide-building-gpt-6/>
