# Release slices

Before you create, move or close a bead in a ledger that opts in to release slices,
read this file. A ledger opts in when `bd config get release.model` prints `rc`. In
any other ledger these rules do not apply, and no slice label is required.

A release slice is a planning target: the part of release `X.Y.Z` that candidate
`rc.N` ships. The candidate itself is a real prerelease, tagged `vX.Y.Z-rc.N` by the
repository's release tool (the `v` is the default; the ledger's `release.tag_prefix` can change it) (see the trunk-dev plugin's `trunk-dev-release-setup`
skill). Slices are cumulative: candidate N ships every slice from `rc.1` to `rc.N`.

## Ledger settings

| Key | Value | Meaning |
| --- | --- | --- |
| `release.model` | `rc` | The ledger uses release slices. |
| `release.current` | `X.Y.Z` | The release that new beads target by default. |
| `release.tag_prefix` | text, default `v` | Optional. The text before the version in a cut tag: `beads_slice` cut requires `<prefix>X.Y.Z-rc.N`, or `<prefix>X.Y.Z` for the final cut. Set `rc/v` for tags like `rc/v3.0.0-rc.2`. The prefix is used as stored, with no trimming. It must start with a letter or digit, use only letters, digits, `.`, `_`, `+`, `-` and `/`, and leave a valid git ref (`git check-ref-format`): no `//`, `..` or `@{`. An invalid prefix, including a key set to an empty value, refuses the cut and names this key. Only an unset key reads as `v`; clear a key with `bd config unset release.tag_prefix`. |
| `release.gate` | `ci` or `tool` | `ci`: the release CI job checks scope before a cut. `tool`: the person or agent who cuts checks it. The setting installs neither check. |

Read them with `bd config get <key>`. Only the maintainer changes them.

## Labels

MUST give each of these beads exactly one `rc.N` label and the `release:X.Y.Z` label
of its release, at creation:

- an epic
- a feature: a `beads-feature` molecule root, or a speckit run root
- a bug
- a task that is not inside a feature

MUST label work that no release plans yet `release:backlog`, with no `rc.N` label.

NEVER label these beads with `rc.N` or `release:*`:

- a workflow step of a feature, or a task under one of its steps, such as a speckit
  task. It follows the slice of its feature root. To find that root, walk the
  parent links up to the first bead with an `rc.N` label.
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
- By default, `bd create --parent` copies the parent's labels to the child. When you
  give a child its own release labels, add `--no-inherit-labels`. After a create
  with a parent, run `bd show ID --json`. Remove any `rc.*`, `release:*` or
  `release:backlog` label that the child must not carry.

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

## Find a cut bead

Run `bd list --label release:X.Y.Z --json` and select the task whose metadata has
`release_cut=rc.N`. Exactly one task must match. When no task or more than one task
matches, stop and tell the maintainer.

## Move a bead to another slice

A move is four writes. Run them in sequence, with no other write between them:

1. Find the cut beads `CUT_A` and `CUT_B` of slices `rc.A` and `rc.B`.
2. Confirm that `rc.B` is not later than the slice of the bead's epic. When it is
   later, stop. Moving the epic is a decision of its own.
3. Run these commands:

   ```sh
   bd label remove ID rc.A
   bd label add ID rc.B
   bd dep remove CUT_A ID
   bd dep add CUT_B ID
   ```

4. When a command fails, stop. Before any cut, read the bead with `bd show ID --json`
   and `bd dep list ID --direction up --json`, and repair the label or the edge.

For a bead with `release:backlog`, replace the first two commands with
`bd label remove ID release:backlog` and `bd label add ID rc.B,release:X.Y.Z`, and
skip `bd dep remove`.

## Cut a slice

1. Run `bd dep list CUT --type blocks --json`. Remove the previous cut bead from the
   list. The other beads are the scope of the slice.
2. Run `bd list --label rc.N,release:X.Y.Z --all --json`. Its beads must be the
   same set as the scope. When the two sets differ, stop and repair them as "Move a
   bead to another slice" describes.
3. Each scope bead must have the status `closed`. When one is open, move it to a
   later slice or wait for it. NEVER cut a candidate while a scope bead is open.
4. The maintainer or the release tool cuts the candidate. The release docs of the
   repository name the method: a merged release PR (release-please), a merge to the
   prerelease branch (semantic-release) or a pushed tag.
5. When the tag `<prefix>X.Y.Z-rc.N` (`release.tag_prefix`, default `v`) exists and its prerelease is public, close the cut
   bead. Record the tag and the release URL in the cut bead's metadata.

## Changes after the first candidate

From the first candidate of a release on, these parts change by addition only:

- the contract
- the schemas
- the config format
- the CLI

A breaking change needs a decision bead that the maintainer resolves first. Work for
a later slice merges behind a feature flag that is off by default. The trunk-dev
plugin's `trunk-dev-feature-flags` skill covers flags.
