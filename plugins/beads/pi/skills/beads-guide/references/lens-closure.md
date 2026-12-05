# Lens: closure

Read `references/evidence.md` of the `beads-guide` skill first: it decides what closing needs.

Checks:
- `children-all-closed`: an epic or feature whose children are all closed. A finished child does not close its parent by itself. Confirm only when cited evidence meets the parent's own acceptance criteria and delivery requirement. The evidence can be the children, a merged PR or another source. Op: `{"op":"close","id":ID,"reason":"<evidence>"}`.
- `merged-but-open`: metadata records `merge_sha`. Check that it landed with `git branch -r --contains SHA` or `gh pr view PR --json state,mergeCommit`. Confirm when it landed and the description names no later delivery step, such as a deployment or a sign-off. Op: close, with the SHA in the reason. When neither the repository nor a forge can show the SHA, the recorded `merge_sha` is the evidence. Confirm, and say that the check was offline.
- `pr-recorded`: metadata names a PR. `gh pr view PR --json state,mergedAt,mergeCommit`. Confirm with a close op when it merged and the delivery requirement is met; confirm without an op when it was closed unmerged; reject when it is still open.
- `referenced-in-commit`: `bd orphans` saw the id in a commit message. Read the commit (`git log --grep ID`). Confirm only when it delivers the bead's acceptance.

Decided checks that never reach you: `open-under-closed-parent`, `closed-while-blocked`, `closed-without-reason`.
