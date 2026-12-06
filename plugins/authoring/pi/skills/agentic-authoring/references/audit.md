# Auditing steering

An audit reviews the agentic files a session loads, `AGENTS.md` and `CLAUDE.md`, rules, skills
and agents, for cost, duplication, conflicts and style. It ends in a report; the changes come after
the user picks from it.

## Lint first

Run `authoring_lint` on the directories that hold the files. It reports the errors the
repository checks would fail on, and the emphasis, hedge and model-name warnings. The rest of the
audit covers what a per-file lint cannot see.

## Every-session cost

Sort each file by what the harness loads, then total what every session pays.

| Surface | Every session | On demand |
| --- | --- | --- |
| `AGENTS.md` and `CLAUDE.md` in scope, global and repository | the full text | |
| always-on rule | the full text | |
| rule with a description or globs | one index line | the text, when read |
| rule with a trigger | nothing | the text, when it fires |
| skill | name and description | `SKILL.md` on load, references when read |
| agent | description | the body, when spawned |
| tool | name, description and schema | |

Estimate tokens as bytes divided by four (`wc -c`), and label every figure an estimate. Flag an
always-on file over 5 KB, and every always-on section that applies only to some tasks: it belongs
in a triggered rule or a skill.

## Duplication and conflicts

- A policy stated in two places, in the same or different words. Search the key phrases of the
  always-on files for echoes in rules, skills and agents.
- A rule that a tool, a gate or a check already enforces.
- A lower layer that contradicts a higher one, by the precedence in [steering](steering.md).
- An index that repeats a listing the harness already renders, such as a rule that lists the skills.

## Style

Read each file against the [writing style](style.md). The lint finds emphasis, hedges and
model names. Judgment finds the rest:

- instructions to verify the work, and blanket "always ask" rules;
- step recipes that a script or the model could replace;
- lists of things to avoid, where one positive example would do;
- rules argued for at length;
- descriptions broader than their trigger.

## Stale files

Flag empty rule files, agents and skills nothing references or loads, directories with no files,
and memory entries that name things that no longer exist.

## Report

- Summary: the files, the every-session token estimate, and the findings by severity.
- Inventory: each file with its surface and token estimate.
- Duplication map: each repeated policy and every file that states it.
- Actions, sorted by the every-session tokens they save, each with its file and line.
