# offload update. Brings the machine's pi packages, and pi itself when asked, up to date.
# Arguments: $1 = "self" to run `pi update --self` too, else empty.
# Prints tab-separated "key value" lines; the last line is "ok" or "fail<TAB>reason".
# Tool output goes to stderr, so stdout carries only these lines.
set -u

emit() { printf '%s\t%s\n' "$1" "$2"; }
fail() {
  printf 'fail\t%s\n' "$1"
  exit 1
}

command -v pi >/dev/null 2>&1 || fail "pi.missing: pi is not on PATH"
cd "$HOME" || fail "home: cannot enter the home directory"
if [ "${1:-}" = self ]; then
  pi update --self --no-approve </dev/null >&2 || fail "pi.self: pi update --self failed"
  emit updated self
fi
pi update --extensions --no-approve </dev/null >&2 || fail "pi.extensions: pi update --extensions failed"
emit updated extensions
printf 'ok\n'
