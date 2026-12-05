# remote-workers provision. Idempotent: clones or updates the repository, runs its setup,
# bootstraps its beads ledger (unless the ledger runs in Dolt server mode) and creates the worktree root.
# Arguments: $1 = repository URL, $2 = clone path, $3 = worktree root ("~/" is expanded in both).
# Prints tab-separated "key value" lines; the last line is "ok" or "fail<TAB>reason".
# Tool output goes to stderr, so stdout carries only these lines.
set -u
export GIT_TERMINAL_PROMPT=0
export GIT_SSH_COMMAND="ssh -o BatchMode=yes"
# Only these transports run, whatever the URL or a url.*.insteadOf rewrite says: ext::, fd::, git://
# and http:// never run. GIT_ALLOW_PROTOCOL overrides every protocol.*.allow setting.
export GIT_ALLOW_PROTOCOL=https:ssh:file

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
# Compares remote URLs without a trailing slash or ".git".
normal() { printf '%s' "$1" | sed -e 's#/*$##' -e 's#\.git$##'; }
# Whether the repository's beads ledger runs against a Dolt server: BEADS_DOLT_SERVER_MODE or
# BEADS_DOLT_SHARED_SERVER set truthy, "dolt_mode": "server" in .beads/metadata.json, or
# "shared-server: true" in .beads/config.yaml. A server holds the data, so there is nothing to bootstrap.
truthy() {
  case $(printf '%s' "${1:-}" | tr '[:upper:]' '[:lower:]') in
    1 | true | yes | on) return 0 ;;
  esac
  return 1
}
beads_server_mode() {
  truthy "${BEADS_DOLT_SERVER_MODE:-}" && return 0
  truthy "${BEADS_DOLT_SHARED_SERVER:-}" && return 0
  [ -f .beads/metadata.json ] && grep -Eq '"dolt_mode"[[:space:]]*:[[:space:]]*"server"' .beads/metadata.json && return 0
  [ -f .beads/config.yaml ] && grep -Eq '^[[:space:]]*(dolt\.)?shared-server:[[:space:]]*(true|yes|on|1)' .beads/config.yaml && return 0
  return 1
}

url=$1
dir=$(expand "$2")
root=$(expand "$3")
emit path "$dir"

command -v git >/dev/null 2>&1 || fail "git.missing: git is not on PATH"

if [ -e "$dir/.git" ]; then
  origin=$(git -C "$dir" remote get-url origin 2>/dev/null) || fail "clone.origin: the clone has no origin remote"
  [ "$(normal "$origin")" = "$(normal "$url")" ] || fail "clone.origin: the clone's origin is another repository; pass another path"
  git -C "$dir" fetch --prune --quiet origin >&2 || fail "clone.fetch: git fetch failed"
  emit action fetched
  default=$(git -C "$dir" symbolic-ref --quiet --short refs/remotes/origin/HEAD 2>/dev/null)
  default=${default#origin/}
  branch=$(git -C "$dir" symbolic-ref --quiet --short HEAD 2>/dev/null)
  if [ -z "$default" ]; then
    emit warn "clone.default: origin/HEAD is not set; the checkout was left as it is"
  elif [ "$branch" != "$default" ]; then
    emit warn "clone.branch: the checkout is on $branch, not $default; it was left as it is"
  elif [ -n "$(git -C "$dir" status --porcelain)" ]; then
    emit warn "clone.dirty: the checkout has changes; it was left as it is"
  elif git -C "$dir" merge --ff-only --quiet "origin/$default" >&2; then
    emit action "fast-forwarded $default"
  else
    emit warn "clone.diverged: $default does not fast-forward to origin/$default; it was left as it is"
  fi
elif [ -e "$dir" ] && [ -n "$(ls -A "$dir" 2>/dev/null)" ]; then
  fail "clone.path: the path exists and is not a git clone"
else
  mkdir -p "$(dirname "$dir")" || fail "clone.path: cannot create the parent directory"
  git clone --quiet "$url" "$dir" >&2 || fail "clone.clone: git clone failed"
  emit action cloned
fi

cd "$dir" || fail "clone.path: cannot enter the clone"

ran=0
if [ -f .mise.toml ] || [ -f mise.toml ] || [ -f .tool-versions ]; then
  command -v mise >/dev/null 2>&1 || fail "setup.mise: the repository uses mise and mise is not on PATH"
  mise trust --yes . >&2 || fail "setup.mise: mise trust failed"
  mise install >&2 || fail "setup.mise: mise install failed"
  emit setup mise
  ran=1
fi
# Run the package managers through mise when the repository pins them there.
run() {
  if [ -n "${has_mise:-}" ]; then mise exec -- "$@"; else "$@"; fi
}
if [ "$ran" = 1 ]; then has_mise=1; fi
if [ -f uv.lock ]; then
  run uv sync >&2 || fail "setup.uv: uv sync failed"
  emit setup uv
  ran=1
fi
if [ -f pnpm-lock.yaml ]; then
  run pnpm install --frozen-lockfile >&2 || fail "setup.pnpm: pnpm install failed"
  emit setup pnpm
  ran=1
fi
if [ -f bun.lock ] || [ -f bun.lockb ]; then
  run bun install --frozen-lockfile >&2 || fail "setup.bun: bun install failed"
  emit setup bun
  ran=1
fi
if [ "$ran" = 0 ]; then
  if [ -f .remote-workers/setup ]; then
    [ -x .remote-workers/setup ] || fail "setup.hook: .remote-workers/setup is not executable"
    ./.remote-workers/setup >&2 || fail "setup.hook: .remote-workers/setup failed"
    emit setup hook
  else
    emit setup none
  fi
fi

if [ -d .beads ] && beads_server_mode; then
  emit beads server
elif [ -d .beads ]; then
  command -v bd >/dev/null 2>&1 || fail "beads.missing: the repository has a beads ledger and bd is not on PATH"
  bd bootstrap --yes >&2 || fail "beads.bootstrap: bd bootstrap failed"
  remotes=$(bd dolt remote list 2>/dev/null) || remotes=""
  case $remotes in
    *git+ssh* | *ssh://* | *git@*) fail "beads.remote: the Dolt remote uses ssh; rewrite it to https as the beads-guide skill's references/setup.md says" ;;
  esac
  emit beads bootstrapped
fi

mkdir -p "$root" || fail "worktrees.root: cannot create the worktree root"
emit worktree_root "$root"
printf 'ok\n'
