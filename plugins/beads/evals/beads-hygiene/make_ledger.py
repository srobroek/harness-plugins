#!/usr/bin/env python3
"""Build a scratch git repository with the seeded eval ledger and print its path."""

from __future__ import annotations

import os
import shutil
import subprocess
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent


def make_ledger() -> Path:
    repo = Path(tempfile.mkdtemp())
    shutil.copytree(HERE / "fixture", repo, dirs_exist_ok=True)
    env = {k: v for k, v in os.environ.items() if k not in ("BEADS_DIR", "HARNESS_BEADS_PIN")}

    def run(*argv: str) -> None:
        subprocess.run(argv, cwd=repo, env=env, check=True, capture_output=True)

    run("git", "init", "-q")
    run("git", "add", "-A")
    run("git", "-c", "user.email=eval@example.invalid", "-c", "user.name=eval", "commit", "-qm", "fixture")
    run("bd", "init", "--init-if-missing", "--skip-hooks", "--skip-agents", "-p", "ev", "-q")
    run("bd", "import", str(HERE / "seed.jsonl"))
    return repo


if __name__ == "__main__":
    print(make_ledger())
