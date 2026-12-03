# remote-workers cleanup. Removes one linked worktree of the configured clone after its branch has landed.
# Never forces: it refuses a worktree outside the worktree root, one of another repository, a main
# checkout, a dirty worktree and commits that no remote ref holds.
# Idempotent: a worktree that is already gone reports "absent".
# Arguments: $1 = worktree path, $2 = the configured clone ("~/" is expanded). The worktree root is
# always <physical clone>.worktrees, derived here; it must be a real directory, not a symlink.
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
# The physical path of an existing directory, symlinks resolved; empty when it cannot be entered.
physical() { (cd "$1" 2>/dev/null && pwd -P); }

worktree=$(expand "$1")
clone=$(expand "$2")
emit path "$worktree"

command -v git >/dev/null 2>&1 || fail "git.missing: git is not on PATH"
[ "${worktree%/}" != "${clone%/}" ] || fail "confine.clone: the path is the configured clone itself; nothing was removed"
clonedir=$(physical "$clone")
[ -n "$clonedir" ] || fail "confine.clone: the configured clone does not exist; nothing was removed"
clonecommon=$(git -C "$clonedir" rev-parse --path-format=absolute --git-common-dir 2>/dev/null) ||
  fail "confine.clone: the configured clone is not a git checkout; nothing was removed"
clonecommon=$(physical "$clonecommon")
[ -n "$clonecommon" ] || fail "confine.clone: cannot resolve the clone's git directory; nothing was removed"
root="$clonedir.worktrees"
[ ! -L "$root" ] || fail "confine.root: $root is a symlink; nothing was removed"
rootdir=$(physical "$root")
[ -n "$rootdir" ] || fail "confine.root: the worktree root $root does not exist; nothing was removed"
[ "$rootdir" = "$root" ] || fail "confine.root: the worktree root $root resolves to $rootdir; nothing was removed"

if [ ! -e "$worktree" ] && [ ! -L "$worktree" ]; then
  parent=$(physical "$(dirname "$worktree")")
  case $parent/ in
    "$rootdir"/*) ;;
    *) fail "confine.root: the path is not under the worktree root; nothing was removed" ;;
  esac
  emit state absent
  printf 'ok\n'
  exit 0
fi

target=$(physical "$worktree")
[ -n "$target" ] || fail "worktree.git: the path is not a directory"
[ "$target" != "$clonedir" ] || fail "confine.clone: the path is the configured clone itself; nothing was removed"
case $target in
  "$rootdir"/*) ;;
  *) fail "confine.root: the path is not under the worktree root once symlinks are resolved; nothing was removed" ;;
esac

gitdir=$(git -C "$target" rev-parse --path-format=absolute --git-dir 2>/dev/null) || fail "worktree.git: the path is not a git worktree"
common=$(git -C "$target" rev-parse --path-format=absolute --git-common-dir 2>/dev/null) || fail "worktree.git: the path is not a git worktree"
[ "$(physical "$common")" = "$clonecommon" ] || fail "confine.repository: the worktree belongs to another repository than the configured clone; nothing was removed"
[ "$gitdir" != "$common" ] || fail "worktree.main: the path is a main checkout; only linked worktrees are removed"
top=$(git -C "$target" rev-parse --show-toplevel 2>/dev/null) || fail "worktree.git: the path is not a git worktree"
[ "$(physical "$top")" = "$target" ] || fail "worktree.top: the path is inside a worktree, not its top directory"

changed=$(git -C "$target" status --porcelain --untracked-files=all | wc -l | tr -d ' ')
[ "$changed" = 0 ] || fail "worktree.dirty: $changed changed or untracked paths; commit and push them or discard them first"
unpushed=$(git -C "$target" rev-list --count HEAD --not --remotes 2>/dev/null) || fail "worktree.head: cannot read HEAD"
[ "$unpushed" = 0 ] || fail "worktree.unpushed: $unpushed commits are on no remote ref; push them first"

branch=$(git -C "$target" symbolic-ref --quiet --short HEAD 2>/dev/null)
git --git-dir="$clonecommon" worktree remove "$target" >&2 || fail "worktree.remove: git worktree remove refused"
emit branch "$branch"
emit state removed
printf 'ok\n'
