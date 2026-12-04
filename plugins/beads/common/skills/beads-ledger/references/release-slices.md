# Release slices

Before you create, move or close a bead in a ledger that opts in to release slices,
read this file. A ledger opts in when `bd config get release.model` prints `rc`. In
any other ledger these rules do not apply, and no slice label is required.

A release slice is a planning target: the part of release `X.Y.Z` that candidate
`rc.N` ships. The candidate itself is a real prerelease, tagged `vX.Y.Z-rc.N` by the
repository's release tool (see the trunk-dev plugin's `trunk-dev-release-setup`
skill). Slices are cumulative: candidate N ships every slice from `rc.1` to `rc.N`.

## Ledger settings

| Key | Value | Meaning |
| --- | --- | --- |
| `release.model` | `rc` | The ledger uses release slices. |
| `release.current` | `X.Y.Z` | The release that new beads target by default. |
| `release.gate` | `ci` or `tool` | `ci`: the release CI job reads the ledger and checks for open scope beads. `tool`: the cut step in this ledger checks. |

Read them with `bd config get <key>`. Only the maintainer changes them.

## Labels

MUST give each of these beads exactly one `rc.N` label and the `release:X.Y.Z` label
of its release, at creation:

- an epic
- a feature: a `beads-feature` molecule root, or a speckit run root
- a bug
- a task that is not inside a feature

MUST label work that no release plans yet `release:backlog`, with no `rc.N` label.

NEVER label these beads with `rc.N`:

- a workflow step of a feature, or a task under one of its steps, such as a speckit
  task. It follows the slice of its feature.
- a cut bead. It carries `release_cut` metadata instead (see "Cut beads").

N is a positive integer with no leading zero. These spellings are deprecated, and
you MUST NOT write them:

- `rc1`
- `rcN-candidate`
- `post-rcN`
- `release:rc.N`
- `release:X.Y.Z-rc.N`
- `release-blocking`
- `*-blocker`

## Epics and children

- An epic carries the slice that it finishes in: the latest slice of its children.
- A child carries its own slice. NEVER give a child a slice later than its epic's.
  To move work past its epic's slice, move the epic first, as a decision of its own.
- `bd create --parent` copies the parent's labels to the child. After you create a
  child with its own slice, run `bd show ID --json`. When it shows two `rc.*`
  labels, remove the inherited one with `bd label remove ID rc.M`.

## Cut beads

- Each slice gets one cut bead: a task with metadata `release_cut=rc.N` and the
  `release:X.Y.Z` label. Title it `Cut X.Y.Z-rc.N`.
- Each cut bead depends on the cut bead of the previous slice. That edge orders the
  cuts. It is not part of the slice's scope.
- Every other `blocks` dependency of the cut bead is a scope bead of the slice. The
  `rc.N` label of each scope bead and the cut bead's edges MUST agree.
- Each release gets one final cut bead, with metadata `release_cut=final` and the
  `release:X.Y.Z` label. It depends on the last candidate's cut bead and owns the
  promotion to stable.

## Move a bead to another slice

Change the label and the edge in one step, so they never disagree:

```sh
bd label remove ID rc.A
bd label add ID rc.B
bd dep remove CUT_A ID
bd dep add CUT_B ID
```

`CUT_A` and `CUT_B` are the cut beads of slices `rc.A` and `rc.B`. For a bead with
`release:backlog`, remove `release:backlog` in the first command, and skip the
`bd dep remove` command.

## Cut a slice

1. Run `bd dep list CUT --json` to list the scope beads of the cut bead. Each one
   must have the status `closed`. NEVER cut a candidate while one is open.
2. The maintainer or the release tool cuts the candidate. The release docs of the
   repository name the method: a merged release PR (release-please), a merge to the
   prerelease branch (semantic-release) or a pushed tag.
3. When the tag `vX.Y.Z-rc.N` exists and its prerelease is public, close the cut
   bead. Record the tag and the release URL in the cut bead's metadata.
4. Open beads that miss the cut move to a later slice, as "Move a bead to another
   slice" describes. NEVER close a cut bead around an open scope bead.

## Changes after the first candidate

From the first candidate of a release on, these parts change by addition only:

- the contract
- the schemas
- the config format
- the CLI

A breaking change needs a decision bead that the maintainer resolves first. Work for
a later slice merges behind a feature flag that is off by default. The trunk-dev
plugin's `trunk-dev-feature-flags` skill covers flags.
