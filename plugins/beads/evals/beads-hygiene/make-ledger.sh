#!/usr/bin/env bash
# Builds a scratch git repo with the seeded eval ledger; prints its path.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
dir=$(mktemp -d)
cd "$dir"
git init -q
cp -R "$here/fixture/." .
git add -A
git -c user.email=eval@example.invalid -c user.name=eval commit -qm fixture
unset BEADS_DIR HARNESS_BEADS_PIN
bd init --init-if-missing --skip-hooks --skip-agents -p ev -q >/dev/null 2>&1
bd import "$here/seed.jsonl" >/dev/null
echo "$dir"
