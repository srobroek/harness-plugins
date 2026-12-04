# Release candidates

Use this reference in a repository whose Beads ledger opts in to release slices:
`bd config get release.model` prints `rc`. The beads plugin's `beads-ledger` skill,
`references/release-slices.md`, gives the ledger rules. This file covers the release
tool.

A release candidate is a real prerelease, tagged `vX.Y.Z-rc.N`, that ships slices
`rc.1` to `rc.N` of release `X.Y.Z`. N matches the ledger's slice number. When every
scope bead of a slice's cut bead has the status `closed`, cut a candidate. Never cut
one on every merge. After the last candidate passes, promote the same tree to the
stable `vX.Y.Z`.

## GitHub: release-please

These facts come from release-please 17.12.0 and its `PrereleaseVersioningStrategy`.

### Open a train

In `release-please-config.json`, set these keys on the package (or at the top level
for every package):

```json
{
  "versioning": "prerelease",
  "prerelease": true,
  "prerelease-type": "rc",
  "release-as": "3.0.0-rc.1"
}
```

- All three of `versioning`, `prerelease` and `prerelease-type` are required. Without
  `"prerelease": true` the strategy writes `3.0.0` with no suffix.
- `prerelease: true` also marks the GitHub release as a prerelease.
- `release-as` sets the first candidate to `3.0.0-rc.1`. The strategy alone writes
  `3.0.0-rc`, with no number. After that release PR merges, remove `release-as` in
  the next PR. Every later release PR keeps `3.0.0-rc.1` while it stays.

### Cut a candidate

1. Check the cut bead as `release-slices.md` ("Cut a slice") describes.
2. Merge the open release PR. release-please tags `vX.Y.Z-rc.N` and publishes the
   prerelease.
3. Check that N in the tag equals the slice number. Each release PR raises only N,
   whatever the commit types, so they stay equal when you merge one release PR per
   slice.
4. Close the cut bead with the tag and the release URL in its metadata.

Leave an unneeded release PR open. release-please updates it on each merge, and
nothing ships until you merge it.

### Promote to stable

1. Check the final cut bead.
2. Open one PR with these config changes:
   - Set `"release-as": "3.0.0"` and `"prerelease": false`.
   - Remove `versioning` and `prerelease-type`.

   `release-as` is required, because the default strategy keeps the suffix:
   `3.0.0-rc.3` plus a fix gives `3.0.1-rc.3`.
3. Merge the release PR that follows. It tags `v3.0.0`.
4. Remove `release-as` in the next PR.

## GitLab: semantic-release

These facts come from semantic-release 25.0.9 with the conventionalcommits preset 9.x,
tested on a local bare remote.

### Branches

- `main` is the prerelease branch: `{ "name": "main", "prerelease": "rc" }`.
- `stable` is the release branch. semantic-release stops with `ERELEASEBRANCHES`
  when no release branch exists on the remote. Thus `stable` lives as long as the
  repository. It is the one long-lived branch that trunk-dev allows.
- `stable` gets no commits of its own. Each push to it moves it ahead to a later
  commit of `main`.
- Protect `stable`: allow the maintainer and the release bot to push, and allow no
  force push. A push without `--force` is then always a fast-forward.

### Set it up

1. Copy `templates/release-candidates.release.config.cjs` to `release.config.cjs`.
   Point its `prepareCmd` at the version sync script (step 2). In the git plugin's
   `assets`, list every manifest that the script writes.
2. Add the `release` job to `.gitlab-ci.yml`. Its template is
   `templates/release-candidates.gitlab-ci.yml`. It is manual on `main` and runs on
   each push to `stable`.
3. Use the conventionalcommits preset. The default preset does not read `feat!` as a
   breaking change, so X.Y.Z can change during a train and N restarts at 1.
4. Create `stable` at the last stable tag:
   `git push origin 'vX.Y.Z^{commit}:refs/heads/stable'`.

On `main`, the config commits the synced versions and `CHANGELOG.md` as
`chore(release): X.Y.Z-rc.N [skip ci]`. On `stable`, the release job does these
steps and commits nothing:

- It syncs the versions in its own workspace.
- It builds and publishes from that workspace.
- It puts the stable release notes on the GitLab release.

The `vX.Y.Z` tag therefore points at the commit of the last candidate.

### Open a train and cut a candidate

1. Merge the change that sets X.Y.Z first, for example the breaking change of a new
   major version. Each later candidate raises only N.
2. Check the cut bead as `release-slices.md` ("Cut a slice") describes.
3. In the latest `main` pipeline, start the manual `release` job. It tags
   `vX.Y.Z-rc.N` and publishes the prerelease.
4. Make sure that N in the tag equals the slice number.
5. Close the cut bead. Record the tag and the release URL in its metadata.

### Promote to stable

1. Check the final cut bead.
2. Push the last candidate's commit to `stable`:
   `git push origin 'vX.Y.Z-rc.N^{commit}:refs/heads/stable'`. When the push is not a
   fast-forward, stop. Something committed to `stable`.
3. The `release` job on `stable` tags `vX.Y.Z` on that commit.
4. The next releasable change on `main` starts the next train, for example
   `vX.Y+1.0-rc.1` after a `feat`.

## Tags

Candidate tags are `vX.Y.Z-rc.N`. To keep a workflow off candidates, match only
plain versions. GitHub filter patterns match the whole tag name, so
`on: push: tags: ['v[0-9]+.[0-9]+.[0-9]+']` skips `v3.0.0-rc.1`. Do not combine
`tags` with `tags-ignore` on one event: GitHub rejects that. A repository with
another tag format documents it as an exception in its release docs.
