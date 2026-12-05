# Lens: status

Checks: `branch-gone`, `worktree-gone`. The bead is active, but its metadata names a branch or worktree that is missing locally and on `origin`.

- Confirm when `git branch -a`, `git worktree list` and `gh pr list --head BRANCH --state all` show no live work for it. When the PR merged, say so: closure owns that.
- When the repository has no `origin` or no reachable forge, the local checks decide. Confirm, and say that the remote check was skipped.
- Reject when the branch exists under another remote, or the worktree path moved and `git worktree list` shows it.
- Op: none. Note what you found; the coordinator reports it.
