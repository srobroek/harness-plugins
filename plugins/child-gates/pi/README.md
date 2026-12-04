# child-gates

Registers the safety and Beads gate packages as required child extensions of pi-subagents, so
every native child starts with the same gates as the session that launched it. It also checks each
launch before pi-subagents runs it, and refuses one whose gates it cannot prove are in force.

## Install

```sh
pi install npm:@srobroek/pi-child-gates
```

Install it in the top-level pi session. It does nothing unless pi has installed `pi-subagents`,
which must export `./required-child-extensions`.

Install one copy only: `pi-subagents` refuses a second registration. `@srobroek/pi-safety` 3.x
shipped this extension too; remove it before installing this package. The package is retired: child-gates
ignores a listed or installed `@srobroek/pi-safety` with a notice and never blocks a launch for it.

## How it works

pi-subagents' foreground children load no ambient extensions. A child runs without cc-safety-net and
without the safety extension unless both are required child extensions. This package's pi
extension, `pi/extensions/child-gates.js` (from `pi-src/child-gates.ts`), registers them through
pi-subagents' API
([Required host extensions](https://github.com/nicobailon/pi-subagents/blob/main/docs/agents.md#required-host-extensions)).

### What children get

child-gates registers these packages in every native child, each one that pi has installed for the
user, in this load order:

1. `cc-safety-net`
2. the packages in `child-gates.extraPackages` (below)
3. `@srobroek/pi-child-gates` (this package)
4. `@srobroek/pi-beads-enforcer`
5. `@srobroek/pi-trunk-dev-policy`
6. `@srobroek/pi-worktrunk-merge-policy`
7. `context-mode`

The extra packages load before pi-beads-enforcer. It prefixes every bash command with store exports,
and a gate that reads the literal command has to see it first. A package that pi did not install is
skipped. An installed package whose `pi.extensions` entries do not resolve is broken, and its child
fails at startup through a sentinel extension.

child-gates owns the one `registerRequiredChildExtensions` registration per parent session. Other
plugins must not register separately; add their packages to `extraPackages` instead.

### Extra packages

Private and host-local gates are never in the default list. Add them under the `child-gates` key of
pi's user settings, `$PI_CODING_AGENT_DIR/settings.json` (or `~/.pi/agent/settings.json`):

```json
{
  "child-gates": {
    "extraPackages": ["@acme/pi-gate", "git:github.com/acme/gates"]
  }
}
```

Only the user settings count. child-gates reads no project `.pi/settings.json` and not pi's merged
settings. Project settings are repository content, and a repository must not change the gates.

An npm name resolves in `$PI_CODING_AGENT_DIR/npm/node_modules/<name>`. A git source takes a form
that `pi install` takes, with an optional `@<ref>` and `.git`:

- `git:<host>/<owner>/<repo>`
- `git:git@<host>:<owner>/<repo>`
- an `ssh://` or `https://` URL

It resolves where pi clones it for the user, `$PI_CODING_AGENT_DIR/git/<host>/<owner>/<repo>`.
child-gates registers every entry of the package's root `pi.extensions`, each file once.

### An invalid key fails closed

child-gates refuses every launch when one of these holds:

- `settings.json` cannot be read, or is not a JSON object.
- The key is not an object.
- `extraPackages` is not an array of trimmed, non-empty names.
- An entry is a git source that child-gates cannot place.
- An entry is not installed, or does not resolve.

The refusal sits in two places:

- A `tool_call` gate on `subagent` and on `subagent_launch`, which a workflow calls for each child.
  It counts the problems and says how to fix them; the session notice and the log line name the
  file, the key and the entry. It holds even when the registration never ran or failed.
- The sentinel, a required child extension, fails a local child at startup when no tool call
  stood in front of it. A child on a machine does not load it.

To recover, fix the entry and run `/reload`, or restart pi.

### Runners and machines

child-gates registers the gates with `requireForAllRunners: false`. A local child loads them. A
child on a machine runs with the gates installed on that host. The remote-workers
doctor keeps hosts in step. child-gates does not check them. Checking a host again waits on
[nicobailon/pi-subagents#3427](https://github.com/nicobailon/pi-subagents/issues/3427).

pi-subagents no longer refuses any runner for these gates. So the refusal of an external runner
and of a `local` pane holds only at the tool call. A schedule tick, a slash command, the RPC
bridge or an auto-resume starts such a child without the gates.

child-gates registers its own file too, so a local child's own launches meet the same gate.

child-gates registers with the pi-subagents that pi loaded. It finds that package from the file
that pi reports for the `subagent` and `subagent_launch` tools (`pi.getAllTools()`), so any
install source works. When that lookup or the registration fails, the `tool_call` check blocks
every `subagent` and `subagent_launch` call and names the problem. Until you fix it, launches on
these other routes are not protected:

- RPC;
- slash commands and their bridges;
- schedules;
- auto-resume.

child-gates also checks each launch tool call itself, before pi-subagents does any work, and gives
a clear refusal. It finds where each child of a `subagent` or `subagent_launch` call runs, the way
pi-subagents 0.90.0 does:

| Child                                                     | Decision                             |
| --------------------------------------------------------- | ------------------------------------ |
| runs here (no machine)                                    | starts                               |
| `machine: local` (a new pane, without the gates)          | refused                              |
| agent with `runner.type` other than `pi`                  | refused                              |
| on a machine                                              | starts, with that host's gates       |
| a scheduled workflow script                               | refused                              |
| a placement or a launch field child-gates cannot work out | refused, never taken for local       |

Placement comes from these sources:

- The call's own `machine` wins: a task's or step's first, then the launch's.
- Otherwise the agent's frontmatter `machine` applies. `subagents.agentOverrides` from the user
  settings, then from the project settings, can change it. child-gates reads every override key
  that could name the agent:
  - its bare name;
  - its `<package>.<name>` runtime name;
  - its aliases.
- The agent's tools are its frontmatter `tools` after the same overrides.

child-gates reads the frontmatter from these agent directories:

- builtin
- package
- user
- project

It resolves them from the session's cwd and, for a child with its own `cwd`, from that cwd too,
as pi-subagents does. The launch is refused in these open cases:

- no definition of the agent;
- two definitions of the same priority that disagree;
- two override keys for the agent that disagree;
- an `agentOverridesByProvider` entry that sets a machine or tools;
- an answer that depends on project trust, or on which cwd it is read from;
- a placement field whose type pi-subagents would coerce, such as a number for `machine`;
- a `runner` value child-gates cannot read exactly.

[Subagent placement limits](#subagent-placement-limits) lists what the tool call cannot see.

### Attestation

Attestation is built and tested but dormant. It runs only when the installed pi-subagents offers
an `admitPlacement` callback in its required child-extension API; 0.90.0 does not.
[docs/pi-subagents-admit-machine.md](docs/pi-subagents-admit-machine.md) proposes the hook. With
it, pi-subagents asks child-gates about each child at launch, on every route. child-gates then
checks a machine child as follows:

1. It resolves the selector to the host pi-subagents would use. A Rex SSH host in the user
   settings and `local` are refused. Otherwise `herdr machine list --json` names the ssh target.
2. Over batch-mode ssh, as pi-subagents' own transport does, it runs the plan command that the
   machine's copy of this package ships:
   `node <agentDir>/npm/node_modules/@srobroek/pi-child-gates/child-gates-plan.js --json`. It passes
   the child's cwd there, base64url-encoded, so the plan applies that project's package settings.
3. That prints the machine's gate plan. Both machines build it with the same code from each
   package's `pi.extensions`. For each package the plan holds:
   - its version, or its commit for a git package;
   - the sha256 of each extension file;
   - the `extensions` filter from that machine's user and project settings, applied in pi's
     order, with `-` force-excludes last.

   It also says whether child-gates itself is loaded there.
4. Each local package must be there at an equal or newer version within the same major, with
   every extension this machine registers. Hashes count only at an equal version. A git package
   needs the same commit, or one that this machine's clone proves descends from it.
5. The machine fails when any of these hold:
   - a package is missing or older, or lacks an extension;
   - a package is on another major, or on another commit line;
   - its settings filter a package off, or do not load it;
   - child-gates is not installed or not loaded there, or its gates are not in force there;
   - it is unreachable, or resolving and asking it take more than 15 seconds in total;
   - its plan is malformed: a duplicate package or extension, a bad hash, version or commit.
   The refusal names the package and the reason, never a path.
6. The refusal hint depends on which side is behind:
   - the machine: run `remote-workers doctor <machine> --fix` or `pi update --extensions` on that host;
   - this machine: run `pi update --extensions` here, then `/reload`.

   The hook only refuses; updates are left to you.
7. A pass lasts up to 10 minutes for one resolved host and cwd. These drop it:
   - a label that now points at another host;
   - a change to the local plan;
   - a new session.


## Limits

These limits come from pi-subagents 0.90.0:

- pi-subagents has no placement admission hook. A child on a machine starts with the gates
  installed on that host, and child-gates does not attest them. Attestation waits for the
  [`admitPlacement` proposal](docs/pi-subagents-admit-machine.md) and for
  [nicobailon/pi-subagents#3427](https://github.com/nicobailon/pi-subagents/issues/3427).
- The `tool_call` check sees only the `subagent` and `subagent_launch` tools. Other routes meet
  pi-subagents' own refusal, with its wording:
  - schedule ticks;
  - the `/run` and `/subagents` slash commands;
  - the slash-subagent bridge;
  - the prompt-template delegation bridge;
  - the RPC bridge;
  - workflow auto-resume.
- A workflow's `subagent_launch` call for a child does not carry the step's `machine`. A fresh
  local workflow child always gets a `cwd`, and a placed one gets none. So the check admits a
  fresh workflow child without `cwd` as a child on a machine.
- A resumed run starts with the gate snapshot it saved at launch. pi-subagents does not merge
  that snapshot with the current gates. It offers no API to read it either. So the check admits a
  resume only for a run that the current registration admitted:
  - It records the run id from each admitted launch's result (`runId`, else `asyncId`).
  - It records the new run id from each admitted resume's result, so a chain of resumes works.
  - The record lives in memory. A reload, a new session or a re-registration clears it.

  Name the run by its full id. A resume by prefix, by `dir` or with appended steps
  is refused, and so is any run started before the current registration. A resume on another
  route, such as RPC or auto-resume, still uses the saved snapshot.
- The sentinel fails a local child only while child-gates' own setup has a problem. It adds no
  check for machines or runners.
- In a child session, the gates come from the list the parent passed down. Every new launch from
  the child gets that list from pi-subagents. In a child, pi-subagents registers the `subagent`
  tool from its inline `pi-subagents:fanout-child` factory. That source shows in pi as
  `<inline:pi-subagents:fanout-child>`. In such a child, child-gates does not register. It checks
  no placement, so the inherited list stays in force. It still refuses two launches there: a launch
  it cannot read, and a resume of a run that this child did not start. A resumed run loads the
  extensions that it saved at its own launch. Launches stay refused for any other
  source: no source, a file outside pi-subagents, or another inline name.
- A child that inherited no gates starts its own children with no gates, the same as its parent.
  That happens only when the top-level session runs without child-gates. The safety extension
  warns about that at session start and in `/safety`. The fix is to load child-gates in the
  top-level session.
- child-gates trusts the label. pi builds the inline source from the name of the factory. A
  trusted SDK host can name its own factory `pi-subagents:fanout-child`, and then it gets the
  child behavior. Pi treats such a host as trusted code.
- A gate added to settings during a run reaches new work only after the top-level session of that
  run restarts. The list that a child inherited is private to pi-subagents, so child-gates cannot
  read it. The upstream request
  [nicobailon/pi-subagents#3427](https://github.com/nicobailon/pi-subagents/issues/3427) asks for a
  way to read the effective list, so that child-gates can verify it.
- pi-subagents does not apply these to a placed run:
  - permissions;
  - tool budgets;
  - tool exclusions;
  - `outputSchema`;
  - nested delegation.
