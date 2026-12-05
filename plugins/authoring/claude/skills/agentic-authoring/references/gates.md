# Gates and refusals

A gate inspects a call before it runs and refuses a harmful one. Examples are a commit on the
wrong branch, a write to a generated file, and a command that bypasses a lock.

## The threat model

A gate guards against honest mistakes and against an agent taking the wrong action. It is not a
defense against deliberate abuse. Build it to catch a wrong action taken in good faith. Leave out
the code that closes every theoretical bypass.

Record a gap that only deliberate evasion reaches as an accepted gap. A command assembled at run
time is an example. Note the gap in a comment at the gate, or in the design notes.

## Fail modes

- An integrity gate fails closed. When it cannot decide (a parse fails, a file is unreadable, a
  subprocess times out), it refuses and says what it could not establish. The Beads close gate and
  the embedded write lock work this way.
- An advisory check fails open: on uncertainty it allows the call and reports nothing.
- On pi, a `tool_call` handler that throws blocks the tool, so an advisory handler catches its own
  errors. An integrity gate lets a refusal through but also turns its own errors into a refusal
  that says what failed.
- Repository content cannot loosen a gate. Read a gate's settings from the user's configuration,
  never from a project file.

## The refusal

The agent reads the refusal and acts on it. A refusal holds:

1. the safe form of the call, or the next step that leads to it;
2. that the agent does not work around the gate with a wrapper, eval, a command substitution,
   another tool or a subagent;
3. that the agent asks the user for permission when no safe form fits.

```text
Refused: `git push --force` rewrites the remote branch. Push the work to a new branch instead. To
rewrite the branch, get the user's approval for the remote commit they reviewed, then run
`git push --force-with-lease=<branch>:<sha>` with that commit as `<sha>`. Do not retry through a
wrapper, eval, another tool or a subagent. If neither form fits, ask the user for permission.
```

## Per harness

- pi: return `{ block: true, reason }` from a `tool_call` handler; the reason is the refusal.
- Claude Code: a `PreToolUse` hook denies the call, with the refusal as its reason.
- A harness permission rule, such as a deny pattern in the settings, holds in every approval
  mode. A gate adds judgment above it, and neither replaces the other.

## Cost and tests

- A gate runs on every matching call. Filter on the tool name and cheap facts first, and cache an
  expensive lookup for the session.
- Each refusal has a test that fails when the refusal is removed.
- Each accepted gap is named where the next reader of the gate finds it.
