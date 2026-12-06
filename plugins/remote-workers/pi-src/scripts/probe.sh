# remote-workers doctor probe. Read-only: prints one tab-separated "key value..." line per fact and ends with
# "probe_done 1"; output without that line is incomplete and is not read.
# Arguments: $2 = "capacity" limits the probe to host, disk, load and CPUs (the pick path), skipping pi, the
# gate plan and the clone. $1 = clone path on this machine (may be empty; "~/" is expanded). pi list and df
# run there when it exists, else in the current directory (the session directory at home, $HOME over ssh).
set -u
export GIT_TERMINAL_PROMPT=0
export GIT_SSH_COMMAND="ssh -o BatchMode=yes"
# The same transport allowlist as provision, for the clone check's git ls-remote.
export GIT_ALLOW_PROTOCOL=https:ssh:file

emit() {
  printf '%s' "$1"
  shift
  for value in "$@"; do printf '\t%s' "$value"; done
  printf '\n'
}

# shellcheck disable=SC2088 # the patterns match a literal "~" argument
expand() {
  case $1 in
    "~") printf '%s' "$HOME" ;;
    "~/"*) printf '%s/%s' "$HOME" "${1#"~/"}" ;;
    *) printf '%s' "$1" ;;
  esac
}

hash_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d ' ' -f 1
  else
    shasum -a 256 "$1" | cut -d ' ' -f 1
  fi
}

dir=$(expand "${1:-}")
mode=${2:-full}
emit probe 1

# Host identity, so a saved machine that resolves to the home machine is never updated as a remote.
emit host_name "$(hostname 2>/dev/null || uname -n 2>/dev/null)"
machine_id=""
for file in /etc/machine-id /var/lib/dbus/machine-id; do
  if [ -z "$machine_id" ] && [ -r "$file" ]; then machine_id=$(head -n 1 "$file"); fi
done
if [ -z "$machine_id" ] && command -v ioreg >/dev/null 2>&1; then
  machine_id=$(ioreg -rd1 -c IOPlatformExpertDevice 2>/dev/null | sed -n 's/.*"IOPlatformUUID" = "\([^"]*\)".*/\1/p' | head -n 1)
fi
emit machine_id "$machine_id"

if [ "$mode" = capacity ]; then
  :
elif command -v pi >/dev/null 2>&1; then
  emit pi "$(pi --version 2>/dev/null | head -n 1)"
  listdir=$PWD
  if [ -n "$dir" ] && [ -d "$dir" ]; then listdir=$dir; fi
  # The listing's own exit status is kept (pi_list ok|failed): a failed list is not an empty inventory.
  # A failed listing's partial stdout is dropped: it is not an inventory.
  if pi_list_out=$(cd "$listdir" && pi list 2>/dev/null); then emit pi_list ok; else pi_list_out=""; emit pi_list failed; fi
  printf '%s\n' "$pi_list_out" | {
    scope=""
    src=""
    while IFS= read -r line; do
      case $line in
        "    "*)
          path=${line#"    "}
          [ -n "$src" ] || continue
          if [ -e "$path/.git" ]; then
            emit pkg "$scope" "$src" "$(git -C "$path" rev-parse HEAD 2>/dev/null)"
          elif [ -f "$path/package.json" ]; then
            version=$(sed -n 's/^[[:space:]]*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$path/package.json" | head -n 1)
            emit pkg "$scope" "$src" "$version"
          else
            emit pkg "$scope" "$src" ""
          fi
          find "$path" -maxdepth 6 -name node_modules -prune -o -type f -path '*child-gates*' -path '*/extensions/*' -print 2>/dev/null |
            sort | while IFS= read -r file; do
              emit ext "$src" "${file#"$path"/}" "$(hash_file "$file")"
            done
          src=""
          ;;
        "  "*) src=${line#"  "} ;;
        *:) scope=$(printf '%s' "$line" | cut -d ' ' -f 1 | tr '[:upper:]' '[:lower:]') ;;
      esac
    done
  }
else
  emit pi ""
fi

if [ "$mode" = capacity ]; then
  emit child_gates_settings no
  emit gate_plan_state unavailable
else
settings="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/settings.json"
if [ -f "$settings" ] && grep -q '"child-gates"' "$settings"; then
  emit child_gates_settings yes
else
  emit child_gates_settings no
fi

# STUB: the safety plugin's gate plan (see plan.ts). Three states: the command is missing
# (unavailable), it exited nonzero (failed), or it reported a plan. The output goes to a temporary
# file, so the command's own exit status is checked, and is sent as hex of its exact bytes
# (gate_plan_hex); the parser decodes and parses the original output, so nothing is stripped.
if command -v child-gates-plan >/dev/null 2>&1; then
  plan_file=$(mktemp 2>/dev/null) || plan_file=""
  if [ -z "$plan_file" ]; then
    emit gate_plan_state failed
  elif child-gates-plan --json >"$plan_file" 2>/dev/null; then
    emit gate_plan_state reported
    emit gate_plan_hex "$(od -An -v -tx1 "$plan_file" | tr -d ' \n')"
  else
    emit gate_plan_state failed
  fi
  [ -z "$plan_file" ] || rm -f "$plan_file"
else
  emit gate_plan_state unavailable
fi
fi

diskdir=$PWD
if [ -n "$dir" ] && [ -d "$dir" ]; then diskdir=$dir; fi
emit disk_kb "$(df -Pk "$diskdir" 2>/dev/null | awk 'NR == 2 { print $4 }')"
if [ -r /proc/loadavg ]; then
  load=$(cut -d ' ' -f 1 /proc/loadavg)
else
  load=$(sysctl -n vm.loadavg 2>/dev/null | tr -d '{}' | awk '{ print $1 }')
fi
emit load "$load"
emit cpus "$(getconf _NPROCESSORS_ONLN 2>/dev/null || nproc 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null)"
emit arch "$(uname -m 2>/dev/null)"

if [ -n "$dir" ] && [ "$mode" != capacity ]; then
  if [ -e "$dir/.git" ]; then
    emit clone present
    emit clone_head "$(git -C "$dir" rev-parse HEAD 2>/dev/null)"
    emit clone_branch "$(git -C "$dir" symbolic-ref --quiet --short HEAD 2>/dev/null)"
    # The default branch and head come from origin itself (its symbolic HEAD), not from a local origin/HEAD.
    remote_head=$(git -C "$dir" ls-remote --symref origin HEAD 2>/dev/null)
    default=$(printf '%s\n' "$remote_head" | sed -n 's|^ref: refs/heads/\(.*\)[[:space:]]HEAD$|\1|p' | head -n 1)
    emit clone_default "$default"
    emit clone_upstream "$(printf '%s\n' "$remote_head" | awk '$2 == "HEAD" && $1 !~ /^ref:/ { print $1; exit }')"
    # A failed git status leaves clone_dirty out: unknown is not clean.
    if status_out=$(git -C "$dir" status --porcelain 2>/dev/null); then
      if [ -z "$status_out" ]; then emit clone_dirty 0; else emit clone_dirty "$(printf '%s\n' "$status_out" | wc -l | tr -d ' ')"; fi
    fi
  else
    emit clone absent
  fi
fi

# The environment checks (advisory: the doctor reports them and never fails or blocks on them). Each is bounded
# by a connect timeout, and a failing one is reported as a state, never as a nonzero exit.
if [ "$mode" != capacity ]; then
  truthy() {
    case $(printf '%s' "${1:-}" | tr '[:upper:]' '[:lower:]') in
      1 | true | yes | on) return 0 ;;
    esac
    return 1
  }
  bounded() {
    if command -v timeout >/dev/null 2>&1; then timeout 10 "$@"; else "$@"; fi
  }
  json_field() { sed -n "s/.*\"$1\"[[:space:]]*:[[:space:]]*\"\{0,1\}\([^\",}]*\)\"\{0,1\}.*/\1/p" "$2" | head -n 1; }

  emit beads_server_mode "${BEADS_DOLT_SERVER_MODE:-}"

  # The Dolt server of the repository's beads ledger: host and port from the environment, else .beads/metadata.json
  # (dolt_server_host, dolt_server_port), else 127.0.0.1:3307. Only checked when the ledger runs in server mode.
  meta=""
  if [ -n "$dir" ] && [ -f "$dir/.beads/metadata.json" ]; then meta=$dir/.beads/metadata.json; fi
  server=0
  if truthy "${BEADS_DOLT_SERVER_MODE:-}" || truthy "${BEADS_DOLT_SHARED_SERVER:-}"; then server=1; fi
  if [ -n "$meta" ] && grep -Eq '"dolt_mode"[[:space:]]*:[[:space:]]*"server"' "$meta"; then server=1; fi
  if [ "$server" = 0 ]; then
    emit dolt_server unconfigured
  else
    host=${BEADS_DOLT_SERVER_HOST:-}
    port=${BEADS_DOLT_SERVER_PORT:-}
    if [ -n "$meta" ]; then
      [ -n "$host" ] || host=$(json_field dolt_server_host "$meta")
      [ -n "$port" ] || port=$(json_field dolt_server_port "$meta")
    fi
    : "${host:=127.0.0.1}" "${port:=3307}"
    if ! command -v nc >/dev/null 2>&1; then
      emit dolt_server unchecked "$host:$port"
    elif ! command -v timeout >/dev/null 2>&1; then
      # nc resolves the host before its -w timer starts, so without `timeout` nothing bounds a stalled lookup.
      emit dolt_server unbounded "$host:$port"
    elif bounded nc -z -w 3 "$host" "$port" >/dev/null 2>&1; then
      emit dolt_server reachable "$host:$port"
    else
      emit dolt_server unreachable "$host:$port"
    fi
  fi

  # Push access to gitlab.aws.dev: an ssh login that answers (GitLab greets with "Welcome to GitLab"). Without
  # `timeout` nothing bounds the session after the handshake, so the check is skipped rather than run unbounded.
  if ! command -v ssh >/dev/null 2>&1; then
    emit gitlab_push unavailable
  elif ! command -v timeout >/dev/null 2>&1; then
    emit gitlab_push unbounded
  elif greeting=$(bounded ssh -T -o BatchMode=yes -o ConnectTimeout=5 git@gitlab.aws.dev 2>&1) || case $greeting in *"Welcome to GitLab"*) true ;; *) false ;; esac; then
    emit gitlab_push ok
  else
    emit gitlab_push failed
  fi

  if command -v sccache >/dev/null 2>&1; then emit sccache yes; else emit sccache no; fi
fi

# The completion marker: a probe without it (cut off, timed out) is never read.
emit probe_done 1
exit 0
