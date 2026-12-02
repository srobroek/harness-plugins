# offload cleanup. Removes one linked worktree after its branch has landed. Never forces:
# it refuses a main checkout, a dirty worktree and commits that no remote ref holds.
# Idempotent: a worktree that is already gone reports "absent".
# Arguments: $1 = worktree path ("~/" is expanded).
# Prints tab-separated "key value" lines; the last line is "ok" or "fail<TAB>reason".
set -u

emit() { printf '%s\t%s\n' "$1" "$2"; }
fail() {
  printf 'fail\t%s\n' "$1"
  exit 1
}
# shellcheck disable=SC2088 # the patterns match a literal "~" argument
expand() {
  case $1 in
    "~") printf '%s' "$HOME" ;;
    "~/"*) printf '%s/%s' "$HOME" "${1#"~/"}" ;;
    *) printf '%s' "$1" ;;
  esac
}

worktree=$(expand "$1")
emit path "$worktree"
if [ ! -e "$worktree" ]; then
  emit state absent
  printf 'ok\n'
  exit 0
fi

command -v git >/dev/null 2>&1 || fail "git.missing: git is not on PATH"
gitdir=$(git -C "$worktree" rev-parse --path-format=absolute --git-dir 2>/dev/null) || fail "worktree.git: the path is not a git worktree"
common=$(git -C "$worktree" rev-parse --path-format=absolute --git-common-dir 2>/dev/null) || fail "worktree.git: the path is not a git worktree"
[ "$gitdir" != "$common" ] || fail "worktree.main: the path is a main checkout; only linked worktrees are removed"
top=$(git -C "$worktree" rev-parse --show-toplevel 2>/dev/null) || fail "worktree.git: the path is not a git worktree"
[ "$(cd "$top" && pwd -P)" = "$(cd "$worktree" && pwd -P)" ] || fail "worktree.top: the path is inside a worktree, not its top directory"

changed=$(git -C "$worktree" status --porcelain --untracked-files=all | wc -l | tr -d ' ')
[ "$changed" = 0 ] || fail "worktree.dirty: $changed changed or untracked paths; commit and push them or discard them first"
unpushed=$(git -C "$worktree" rev-list --count HEAD --not --remotes 2>/dev/null) || fail "worktree.head: cannot read HEAD"
[ "$unpushed" = 0 ] || fail "worktree.unpushed: $unpushed commits are on no remote ref; push them first"

branch=$(git -C "$worktree" symbolic-ref --quiet --short HEAD 2>/dev/null)
git --git-dir="$common" worktree remove "$worktree" >&2 || fail "worktree.remove: git worktree remove refused"
emit branch "$branch"
emit state removed
printf 'ok\n'
