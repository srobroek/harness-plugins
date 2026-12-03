# remote-workers update. Brings the machine's pi packages, and pi itself when asked, up to date.
# Arguments: $1 = "self" to run `pi update --self` too, else empty; $2 and $3 = the host name and
# machine id this machine must have; $4 and $5 = home's host name and machine id, which it must not.
# Before either update it reads its own identity on this same connection and refuses when that is
# unknown, differs from $2/$3, or matches home's.
# Prints tab-separated "key value" lines; the last line is "ok" or "fail<TAB>reason".
# Tool output goes to stderr, so stdout carries only these lines.
set -u

emit() { printf '%s\t%s\n' "$1" "$2"; }
fail() {
  printf 'fail\t%s\n' "$1"
  exit 1
}

# The same identity the probe reports.
host_name=$(hostname 2>/dev/null || uname -n 2>/dev/null)
machine_id=""
for file in /etc/machine-id /var/lib/dbus/machine-id; do
  if [ -z "$machine_id" ] && [ -r "$file" ]; then machine_id=$(head -n 1 "$file"); fi
done
if [ -z "$machine_id" ] && command -v ioreg >/dev/null 2>&1; then
  machine_id=$(ioreg -rd1 -c IOPlatformExpertDevice 2>/dev/null | sed -n 's/.*"IOPlatformUUID" = "\([^"]*\)".*/\1/p' | head -n 1)
fi

expected_host=${2:-}
expected_id=${3:-}
home_host=${4:-}
home_id=${5:-}
[ -n "$host_name" ] && [ -n "$machine_id" ] || fail "identity.unknown: cannot read this host's name and machine id; nothing was updated"
[ -n "$expected_host" ] && [ -n "$expected_id" ] || fail "identity.unknown: no expected identity was given; nothing was updated"
[ -n "$home_host" ] && [ -n "$home_id" ] || fail "identity.unknown: home's identity was not given; nothing was updated"
if [ "$machine_id" = "$home_id" ] || [ "$host_name" = "$home_host" ]; then
  fail "identity.home: this host is the home machine ($host_name); nothing was updated"
fi
if [ "$machine_id" != "$expected_id" ] || [ "$host_name" != "$expected_host" ]; then
  fail "identity.mismatch: this host is $host_name, not the probed $expected_host; nothing was updated"
fi

command -v pi >/dev/null 2>&1 || fail "pi.missing: pi is not on PATH"
cd "$HOME" || fail "home: cannot enter the home directory"
if [ "${1:-}" = self ]; then
  pi update --self --no-approve </dev/null >&2 || fail "pi.self: pi update --self failed"
  emit updated self
fi
pi update --extensions --no-approve </dev/null >&2 || fail "pi.extensions: pi update --extensions failed"
emit updated extensions
printf 'ok\n'
