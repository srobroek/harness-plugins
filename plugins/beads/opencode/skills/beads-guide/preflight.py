#!/usr/bin/env python3
"""Read-only preflight checks for a Beads ledger."""

from __future__ import annotations

import argparse
import datetime as dt
import json
import math
import os
import re
import shlex
import shutil
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

CHECK_IDS = (
    "bd-available",
    "bd-version-supported",
    "store-reachable",
    "store-is-embedded",
    "actor-identity",
    "ready-work-readable",
    "no-stale-lease-on-open-work",
    "remote-sync-configured",
    "release-slices",
)

# A cold embedded store takes 30-50 s to open, so a shorter bound fails a healthy
# ledger. 60 s covers that with headroom; agents run this through bash (300 s default).
DEFAULT_TIMEOUT_SECONDS = 60.0
STALE_LEASE_LIMIT = 50
SETUP_RULE = "see the beads-guide skill's references/setup.md"
BOOTSTRAP_FIX = "bd bootstrap --yes"
INIT_FIX = "bd init --init-if-missing --skip-hooks --skip-agents"


class CommandResult:
    def __init__(
        self,
        returncode: int,
        stdout: str,
        stderr: str,
        *,
        command: tuple[str, ...] = (),
        timeout_seconds: float | None = None,
        timed_out: bool = False,
    ):
        self.returncode = returncode
        self.stdout = stdout
        self.stderr = stderr
        self.command = command
        self.timeout_seconds = timeout_seconds
        self.timed_out = timed_out


def timeout_for(state: dict[str, Any]) -> float:
    return float(state.get("timeout_seconds", DEFAULT_TIMEOUT_SECONDS))


def command_text(command: CommandResult) -> str:
    return " ".join(command.command) or "bd command"


def timeout_detail(command: CommandResult) -> str:
    seconds = command.timeout_seconds
    rendered = f"{seconds:g}" if seconds is not None else "the configured limit"
    return f"{command_text(command)} timed out after {rendered} seconds"


def timeout_result(command: CommandResult, *, store_reachable: bool = False, note: str | None = None) -> dict[str, Any]:
    detail = timeout_detail(command)
    if note:
        detail = f"{detail}; {note}"
    status = "fail" if store_reachable else "warn"
    return result(status, detail, "rerun with --timeout SECONDS or inspect the .beads store")


def run_command(
    command: tuple[str, ...], timeout_seconds: float = DEFAULT_TIMEOUT_SECONDS, *, env: dict[str, str] | None = None
) -> CommandResult:
    command_env = os.environ.copy() if env is None else env
    try:
        result = subprocess.run(
            list(command),
            env=command_env,
            capture_output=True,
            text=True,
            errors="replace",
            timeout=timeout_seconds,
            check=False,
        )
    except FileNotFoundError:
        return CommandResult(127, "", f"{command[0]} was not found on PATH", command=command, timeout_seconds=timeout_seconds)
    except subprocess.TimeoutExpired:
        return CommandResult(124, "", "", command=command, timeout_seconds=timeout_seconds, timed_out=True)
    return CommandResult(
        result.returncode,
        result.stdout,
        result.stderr,
        command=command,
        timeout_seconds=timeout_seconds,
    )


def run_bd(args: list[str], timeout_seconds: float = DEFAULT_TIMEOUT_SECONDS) -> CommandResult:
    env = os.environ.copy()
    env.setdefault("BD_NO_PAGER", "1")
    env.setdefault("BD_NON_INTERACTIVE", "1")
    env.setdefault("PAGER", "cat")
    env.setdefault("GIT_PAGER", "cat")
    return run_command(("bd", *args), timeout_seconds, env=env)


def run_git(args: list[str], timeout_seconds: float = DEFAULT_TIMEOUT_SECONDS) -> CommandResult:
    return run_command(("git", *args), timeout_seconds)

def detail_error(result: CommandResult) -> str:
    if result.timed_out:
        return timeout_detail(result)
    for stream in (result.stderr, result.stdout):
        if isinstance(stream, str) and stream.strip():
            return stream.strip().replace("\n", " ")
    return f"command exited {result.returncode}"



def result(status: str, detail: str, fix: str | None = None) -> dict[str, Any]:
    return {"status": status, "detail": detail, "fix": fix}


def version_from(text: Any) -> tuple[int, int, int, str | None] | None:
    if not isinstance(text, str):
        return None
    match = re.search(
        r"(?<![0-9A-Za-z])v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?(?![0-9A-Za-z.-])",
        text,
    )
    if not match:
        return None
    return (
        int(match.group(1)),
        int(match.group(2)),
        int(match.group(3)),
        match.group(4),
    )


def parse_json(text: Any) -> Any:
    if not isinstance(text, str):
        raise TypeError("command output was not text")
    return json.loads(text.strip())


def rows_from(value: Any) -> list[dict[str, Any]] | None:
    if isinstance(value, list):
        return value if all(isinstance(row, dict) for row in value) else None
    if not isinstance(value, dict):
        return None
    for key in ("items", "issues", "ready", "results", "data"):
        candidate = value.get(key)
        if isinstance(candidate, list):
            return candidate if all(isinstance(row, dict) for row in candidate) else None
    if "id" in value:
        return [value]
    if not value:
        return []
    return None


def item_count(value: Any) -> int | None:
    rows = rows_from(value)
    return None if rows is None else len(rows)


def first_nonblank(*values: Any) -> str | None:
    for value in values:
        if isinstance(value, str) and value.strip():
            return value.strip()
    return None


def assigned_to(item: dict[str, Any]) -> str | None:
    metadata = item.get("metadata")
    metadata = metadata if isinstance(metadata, dict) else {}
    return first_nonblank(
        item.get("assignee"),
        item.get("assigned_to"),
        item.get("owner"),
        metadata.get("assignee"),
        metadata.get("assigned_to"),
        metadata.get("owner"),
    )


def lease_expiry(item: dict[str, Any]) -> tuple[Any, dt.datetime] | None:
    expiry_names = {
        "leaseexpiresat",
        "leaseexpiry",
        "leaseexpires",
        "leaseexpiration",
        "leaseexpirationat",
        "leaseuntil",
        "leaseuntilat",
    }

    def walk(value: Any) -> tuple[Any, dt.datetime] | None:
        if isinstance(value, dict):
            for key, child in value.items():
                normalized = re.sub(r"[^a-z0-9]", "", str(key).lower())
                if normalized in expiry_names:
                    parsed = parse_timestamp(child)
                    if parsed is not None:
                        return child, parsed
                nested = walk(child)
                if nested is not None:
                    return nested
        elif isinstance(value, list):
            for child in value:
                nested = walk(child)
                if nested is not None:
                    return nested
        return None

    return walk(item)


def parse_timestamp(value: Any) -> dt.datetime | None:
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        seconds = float(value)
        if seconds > 10_000_000_000:
            seconds /= 1000
        try:
            return dt.datetime.fromtimestamp(seconds, tz=dt.UTC)
        except (OverflowError, OSError, ValueError):
            return None
    if not isinstance(value, str) or not value.strip():
        return None
    text = value.strip().replace("Z", "+00:00")
    try:
        parsed = dt.datetime.fromisoformat(text)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=dt.UTC)
    return parsed.astimezone(dt.UTC)




def path_remedy(directory: str) -> str:
    return f'export PATH={shlex.quote(directory)}":$PATH"'


def check_bd_available(state: dict[str, Any]) -> dict[str, Any]:
    path = shutil.which("bd")
    if path is None:
        state["bd_available"] = False
        return result(
            "fail",
            "bd does not resolve on PATH",
            path_remedy("<directory-containing-bd>"),
        )
    command = run_bd(["--version"], timeout_for(state))
    state["version_command"] = command
    if command.timed_out:
        state["bd_available"] = False
        return timeout_result(command)
    if command.returncode != 0:
        state["bd_available"] = False
        return result("fail", f"bd resolves to {path}, but bd --version failed: {detail_error(command)}")
    state["bd_available"] = True
    version = version_from(command.stdout)
    state["version"] = version
    if version is None:
        state["bd_available"] = False
        return result("fail", "bd --version did not contain a parseable semantic version")
    state["bd_available"] = True
    rendered = command.stdout.strip().splitlines()[0]
    return result("pass", f"bd resolves to {path}; {rendered}")


def check_bd_version_supported(state: dict[str, Any]) -> dict[str, Any]:
    if "version_command" not in state:
        check_bd_available(state)
    command = state.get("version_command")
    if isinstance(command, CommandResult) and command.timed_out:
        return timeout_result(command)
    if not state.get("bd_available"):
        return result("skip", "bd is unavailable, so its version cannot be checked")
    version = state.get("version")
    if version is None:
        return result("fail", "bd --version did not contain a parseable semantic version")
    major, minor, patch, prerelease = version
    rendered = f"{major}.{minor}.{patch}"
    if prerelease:
        return result(
            "fail",
            f"bd version {rendered}-{prerelease} is a prerelease; stable 1.3.0 or later is required",
            None,
        )
    if (major, minor, patch) < (1, 3, 0):
        return result(
            "fail",
            f"bd version {rendered} is older than stable 1.3.0",
            None,
        )
    return result("pass", f"bd version {rendered} is stable and supported")


def load_info(state: dict[str, Any]) -> tuple[Any | None, CommandResult]:
    if "info_command" in state:
        return state.get("info_json"), state["info_command"]
    command = run_bd(["info", "--json"], timeout_for(state))
    state["info_command"] = command
    if command.returncode != 0:
        return None, command
    try:
        value = parse_json(command.stdout)
    except (TypeError, json.JSONDecodeError):
        return None, command
    state["info_json"] = value
    return value, command


def missing_database(command: CommandResult) -> bool:
    return "no beads database found" in detail_error(command).lower()


def origin_has_dolt_data(state: dict[str, Any]) -> bool:
    command = state.get("origin_command")
    if not isinstance(command, CommandResult):
        command = run_git(["ls-remote", "origin", "refs/dolt/data"], timeout_for(state))
        state["origin_command"] = command
    if command.returncode != 0 or not isinstance(command.stdout, str):
        return False
    return any(
        len(fields) >= 2 and fields[1] == "refs/dolt/data"
        for fields in (line.split() for line in command.stdout.splitlines())
    )


def missing_database_result(state: dict[str, Any], command: CommandResult) -> dict[str, Any]:
    detail = f"bd info --json failed: {detail_error(command)}; {SETUP_RULE}"
    if origin_has_dolt_data(state):
        return result("fail", f"{detail}; git origin has refs/dolt/data", BOOTSTRAP_FIX)
    return result("fail", f"{detail}; confirm the git origin first, then initialize the local store", INIT_FIX)


def check_store_reachable(state: dict[str, Any]) -> dict[str, Any]:
    value, command = load_info(state)
    if command.timed_out:
        return timeout_result(command, store_reachable=True)
    if command.returncode != 0:
        if missing_database(command):
            return missing_database_result(state, command)
        return result("fail", f"bd info --json failed: {detail_error(command)}", None)
    if not isinstance(value, dict):
        return result("fail", "bd info --json returned JSON that is not an object", None)
    config = value.get("config")
    prefix = config.get("issue_prefix") if isinstance(config, dict) else None
    if not isinstance(prefix, str) or not prefix.strip():
        return result("fail", "bd info --json has no config.issue_prefix", None)
    return result("pass", f"store reachable; config.issue_prefix={prefix.strip()}")


def check_store_embedded(state: dict[str, Any]) -> dict[str, Any]:
    value, command = load_info(state)
    if command.timed_out:
        return timeout_result(command)
    if command.returncode != 0 or not isinstance(value, dict):
        return result("skip", "bd info --json was not available, so store mode cannot be determined")
    mode = str(value.get("mode", "")).strip().lower()
    database_path = value.get("database_path")
    path_text = str(database_path).strip() if database_path is not None else ""
    path_parts = {part.lower() for part in Path(path_text).parts}
    config = value.get("config")
    config = config if isinstance(config, dict) else {}
    server_modes = {"server", "shared", "proxied", "proxy", "sql-server", "global"}
    server_configured = mode in server_modes or any("server" in str(key).lower() for key in config)
    if server_configured:
        return result("warn", f"server configuration detected (mode={mode or 'unspecified'}); an embedded .beads store is expected")
    if ".beads" in path_parts and mode in {"", "direct", "embedded", "local"}:
        return result("pass", f"embedded .beads store: yes (mode={mode or 'unspecified'}, database_path={path_text})")
    if path_text or mode:
        return result("warn", f"embedded .beads store: no or unconfirmed (mode={mode or 'unspecified'}, database_path={path_text or 'unspecified'}); an embedded .beads store is expected")
    return result("skip", "bd info --json omitted mode and database_path, so store mode cannot be determined")


def check_actor_identity(_: dict[str, Any]) -> dict[str, Any]:
    for name in ("BEADS_ACTOR", "BD_ACTOR"):
        value = os.environ.get(name, "")
        if value.strip():
            return result("pass", f"{name} is set")
    return result("fail", "BEADS_ACTOR and BD_ACTOR are both unset or blank", "in a main session, export BEADS_ACTOR='your-name'; subagent shells get BD_ACTOR from the beads plugin")


def check_ready_work(state: dict[str, Any]) -> dict[str, Any]:
    command = run_bd(["ready", "--json"], timeout_for(state))
    state["ready_command"] = command
    if command.timed_out:
        return timeout_result(command)
    if command.returncode != 0:
        fix = f"see store-reachable remedy ({SETUP_RULE})" if missing_database(command) else "bd ready --json"
        return result("fail", f"bd ready --json failed: {detail_error(command)}", fix)
    try:
        value = parse_json(command.stdout)
    except (TypeError, json.JSONDecodeError):
        return result("fail", "bd ready --json returned unparseable JSON", "bd ready --json")
    count = item_count(value)
    if count is None:
        return result("fail", "bd ready --json returned an unrecognized JSON shape", "bd ready --json")
    return result("pass", f"bd ready --json is readable; {count} ready items returned")


def check_stale_leases(state: dict[str, Any]) -> dict[str, Any]:
    if not state.get("run_stale_leases", False):
        return result(
            "skip",
            "no-stale-lease-on-open-work is opt-in for cost; pass --include-slow or select it with --only no-stale-lease-on-open-work",
        )
    help_command = run_bd(["list", "--help"], timeout_for(state))
    if help_command.timed_out:
        return timeout_result(help_command)
    if help_command.returncode != 0:
        return result("skip", f"bd list --help failed, so --json and a result bound cannot be verified: {detail_error(help_command)}")
    help_text = f"{help_command.stdout}\n{help_command.stderr}"
    if "--json" not in help_text:
        return result("skip", "bd list --help does not advertise --json; stale leases cannot be inspected and no result bound can be verified")
    has_limit = "--limit" in help_text
    if has_limit:
        limit_note = f"capped at {STALE_LEASE_LIMIT} rows with --limit"
    else:
        limit_note = "bd list --help advertises no result bound; relies on --timeout"
    list_args = ["list", "--status=open"]
    if has_limit:
        list_args.extend(["--limit", str(STALE_LEASE_LIMIT)])
    list_args.append("--json")
    command = run_bd(list_args, timeout_for(state))
    state["list_command"] = command
    command_name = command_text(command)
    if command.timed_out:
        return timeout_result(command, note=limit_note)
    if command.returncode != 0:
        return result("fail", f"{command_name} failed: {detail_error(command)}; {limit_note}", command_name)
    try:
        value = parse_json(command.stdout)
    except (TypeError, json.JSONDecodeError):
        return result("fail", f"{command_name} returned unparseable JSON; {limit_note}", command_name)
    rows = rows_from(value)
    if rows is None:
        return result("fail", f"{command_name} returned an unrecognized JSON shape; {limit_note}", command_name)
    now = dt.datetime.now(dt.UTC)
    stale: list[tuple[str, Any]] = []
    for row in rows:
        if not assigned_to(row):
            continue
        expiry = lease_expiry(row)
        if expiry is not None and expiry[1] <= now:
            stale.append((str(row.get("id", "unknown")), expiry[0]))
    if stale:
        labels = ", ".join(f"{issue} (expired {when})" for issue, when in stale)
        return result("warn", f"stale assigned leases: {labels}; {limit_note}", "bd unclaim <id>")
    return result("pass", f"no expired leases among {len(rows)} open beads; {limit_note}")




def is_ssh_remote(url: str) -> bool:
    """Whether a Dolt remote URL uses ssh: git+ssh://, ssh://, or scp-like user@host:path."""
    if re.match(r"(?:git\+ssh|ssh)://", url, re.IGNORECASE):
        return True
    return "://" not in url and re.match(r"[^@/\s]+@[^/\s]+:", url) is not None


REMOTE_HOST = r"(?:[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?|\[[0-9A-Fa-f:.]+\])"
REMOTE_PATH = r"[A-Za-z0-9._~-]+(?:/[A-Za-z0-9._~-]+)*"
SSH_SCHEME = re.compile(rf"(?:git\+ssh|ssh)://(?:[A-Za-z0-9._~-]+@)?({REMOTE_HOST})/({REMOTE_PATH})", re.IGNORECASE)
SSH_SCP = re.compile(rf"[A-Za-z0-9._~-]+@({REMOTE_HOST}):({REMOTE_PATH})")


def https_remote(url: str) -> str | None:
    """The https form of an ssh Dolt remote, or None when it is not ssh or its https form is ambiguous."""
    match = SSH_SCHEME.fullmatch(url) or SSH_SCP.fullmatch(url)
    if not match:
        return None
    host, path = match.group(1), match.group(2)
    if any(segment in (".", "..") for segment in path.split("/")):
        return None
    return f"git+https://{host}/{path}"


def remote_rewrite(remotes: list[tuple[str, str]]) -> str | None:
    """The exact commands that rewrite ssh remotes to https, every argument quoted; None when any is ambiguous."""
    steps: list[str] = []
    for name, url in remotes:
        https = https_remote(url)
        if https is None:
            return None
        steps += [f"bd dolt remote remove {shlex.quote(name)}", f"bd dolt remote add {shlex.quote(name)} {shlex.quote(https)}"]
    return " && ".join(steps)


def check_remote_sync(state: dict[str, Any]) -> dict[str, Any]:
    command = run_bd(["dolt", "remote", "list"], timeout_for(state))
    if command.timed_out:
        return timeout_result(command)
    if command.returncode != 0:
        return result("skip", f"bd dolt remote list failed; remote configuration cannot be determined read-only: {detail_error(command)}")
    if not isinstance(command.stdout, str):
        return result("skip", "bd dolt remote list returned non-text output; remote configuration cannot be determined")
    text = command.stdout.strip()
    if not text:
        return result("skip", "bd dolt remote list returned no output; remote configuration cannot be determined")
    if text.lower().rstrip(".") == "no remotes configured":
        return result(
            "warn",
            "no Dolt remote configured; bd dolt push exits 0 without pushing when no remote exists",
            "bd dolt remote add origin git+https://github.com/OWNER/REPO.git",
        )
    lines = [line for line in text.splitlines() if line.strip()]
    valid_prefixes = ("http://", "https://", "ssh://", "git://", "git@", "file://", "git+ssh://", "git+https://", "git+http://", "git+file://")
    ssh: list[tuple[str, str]] = []
    for line in lines:
        fields = line.split()
        if len(fields) != 2:
            return result("skip", "bd dolt remote list returned an unrecognized remote list")
        remote_name, remote_url = fields
        valid_name = bool(re.fullmatch(r"[A-Za-z0-9._-]+", remote_name))
        ssh_url = is_ssh_remote(remote_url)
        valid_url = ssh_url or remote_url.startswith(valid_prefixes)
        if not valid_name or not valid_url:
            return result("skip", "bd dolt remote list returned an unrecognized remote list")
        if ssh_url:
            ssh.append((remote_name, remote_url))
    if ssh:
        named = ", ".join(f"{name} ({url})" for name, url in ssh)
        fix = remote_rewrite(ssh)
        ambiguous = "" if fix is not None else "; its https URL is ambiguous, so rewrite it by hand with bd dolt remote remove and bd dolt remote add"
        return result("warn", f"Dolt remote {named} uses ssh; a ledger shared across hosts needs a git+https remote{ambiguous}", fix)
    return result("pass", "Dolt remote configured: yes")


# Release slices: the Python twin of shared/release-slices.ts and opencode/src/release-labels.ts.
# Both run rules (a)-(e) of the beads-ledger release-slices reference over the same bd JSON and are
# tested on one fixture (plugins/beads/shared/fixtures/release-slices.json); keep them in parity.

RC_MODEL = "rc"
BACKLOG_LABEL = "release:backlog"
CUT_METADATA_KEY = "release_cut"
FINAL_CUT = "final"
RELEASE_FINDINGS_SHOWN = 3
# bd 1.3.4 gives a root poured from the beads-feature formula the type "molecule", not "feature".
FEATURE_ROOT_TYPES = frozenset({"feature", "molecule"})
SLICED_TYPES = frozenset({"epic", "bug", "task"}) | FEATURE_ROOT_TYPES
# A slice number has no leading zero and at most four digits, as in release-labels.ts.
SLICE_LABEL = re.compile(r"rc\.([1-9][0-9]{0,3})")
# Each version component has at most six digits, as in release-labels.ts.
RELEASE_LABEL = re.compile(r"release:([0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6})")
DEPRECATED_LABELS = (
    re.compile(r"rc[0-9]+"),
    re.compile(r"rc\.?[0-9]+-candidate"),
    re.compile(r"post-rc\.?[0-9]+"),
    re.compile(r"release:rc\.?[0-9]+"),
    re.compile(r"release:[0-9]+\.[0-9]+\.[0-9]+-rc\.?[0-9]+"),
    re.compile(r"release-blocking"),
)


def slice_number(label: str) -> int | None:
    match = SLICE_LABEL.fullmatch(label)
    return int(match.group(1)) if match else None


def release_version(label: str) -> str | None:
    match = RELEASE_LABEL.fullmatch(label)
    return match.group(1) if match else None


def is_deprecated_slice_label(label: str) -> bool:
    return label.endswith("-blocker") or any(pattern.fullmatch(label) for pattern in DEPRECATED_LABELS)


def is_release_label(label: str) -> bool:
    """Whether a label belongs to the release grammar, valid or deprecated. Every rc.* label does."""
    return (
        slice_number(label) is not None
        or release_version(label) is not None
        or label.startswith(("release:", "rc."))
        or is_deprecated_slice_label(label)
    )


def label_problem(label: str) -> str | None:
    if is_deprecated_slice_label(label):
        return f"deprecated label {label}"
    if label.startswith("release:") and label != BACKLOG_LABEL and release_version(label) is None:
        return f"malformed release label {label}"
    if label.startswith("rc.") and slice_number(label) is None:
        return f"malformed slice label {label}"
    return None


def compare_versions(a: str, b: str) -> int:
    left = [int(part) for part in a.split(".")]
    right = [int(part) for part in b.split(".")]
    for index in range(3):
        diff = left[index] - right[index]
        if diff:
            return diff
    return 0


def read_slice(labels: list[str], is_cut: bool = False) -> tuple[dict[str, Any], list[str]]:
    """A bead's slice state ({kind, slice?, release?}) and every grammar problem of its labels."""
    problems = [problem for problem in (label_problem(label) for label in labels) if problem]
    slices = [label for label in labels if slice_number(label) is not None]
    releases = [label for label in labels if release_version(label) is not None]
    backlog = BACKLOG_LABEL in labels
    if len(slices) > 1:
        problems.append(f"more than one slice label: {', '.join(slices)}")
    if len(releases) > 1:
        problems.append(f"more than one release label: {', '.join(releases)}")
    release = release_version(releases[0]) if releases else None
    number = slice_number(slices[0]) if slices else None
    if is_cut:
        if number is not None:
            problems.append("a cut bead carries no rc.N label")
        if backlog:
            problems.append(f"a cut bead carries no {BACKLOG_LABEL} label")
        if release is None:
            problems.append("a cut bead needs a release:X.Y.Z label")
            return {"kind": "none"}, problems
        return {"kind": "cut", "release": release}, problems
    if backlog:
        if number is not None or release is not None:
            problems.append(f"{BACKLOG_LABEL} stands alone, without rc.N or release:X.Y.Z")
        return {"kind": "backlog"}, problems
    if number is not None and release is None:
        problems.append(f"rc.{number} needs a release:X.Y.Z label")
    if number is None and release is not None:
        problems.append(f"release:{release} needs an rc.N label")
    if number is not None and release is not None:
        return {"kind": "sliced", "slice": number, "release": release}, problems
    return {"kind": "none"}, problems


def envelope_data(value: Any) -> Any:
    if isinstance(value, dict) and "schema_version" in value and "data" in value:
        return value["data"]
    return value


def read_config(value: Any) -> tuple[str, str | None]:
    """("value", text), ("unset", None) for bd 1.3.4's "value": "", or ("invalid", None) for any other shape."""
    data = envelope_data(value)
    if not isinstance(data, dict) or not isinstance(data.get("value"), str):
        return "invalid", None
    text = data["value"].strip()
    return ("value", text) if text else ("unset", None)


def config_value(value: Any) -> str | None:
    return read_config(value)[1]


def snapshot_from(value: Any, current: str | None = None) -> dict[str, Any] | str:
    """A snapshot {issues, edges, current} from bd list --all --json --limit 0, or an error message."""
    rows = envelope_data(value)
    if not isinstance(rows, list):
        return "bd list --all --json --limit 0 did not return an array of issues"
    issues: list[dict[str, Any]] = []
    edges: list[dict[str, str]] = []
    for row in rows:
        if not isinstance(row, dict) or not isinstance(row.get("id"), str):
            continue
        parent = row.get("parent") if isinstance(row.get("parent"), str) and row.get("parent") else None
        for dep in row.get("dependencies") or []:
            if not isinstance(dep, dict) or not isinstance(dep.get("depends_on_id"), str):
                continue
            source = dep["issue_id"] if isinstance(dep.get("issue_id"), str) else row["id"]
            kind = dep["type"] if isinstance(dep.get("type"), str) else "blocks"
            edges.append({"from": source, "to": dep["depends_on_id"], "type": kind})
            if kind == "parent-child" and source == row["id"] and parent is None:
                parent = dep["depends_on_id"]
        metadata = row.get("metadata")
        if isinstance(metadata, str):
            try:
                metadata = json.loads(metadata) if metadata.strip() else {}
            except json.JSONDecodeError:
                metadata = {}
        issue_type = row.get("issue_type") if isinstance(row.get("issue_type"), str) else row.get("type")
        issues.append(
            {
                "id": row["id"],
                "type": issue_type if isinstance(issue_type, str) else "",
                "status": row["status"] if isinstance(row.get("status"), str) else "",
                "labels": [label for label in row.get("labels") or [] if isinstance(label, str)],
                "metadata": metadata if isinstance(metadata, dict) else {},
                "parent": parent,
            }
        )
    return {"issues": issues, "edges": edges, "current": current}


def cut_value(issue: dict[str, Any]) -> int | str | None:
    # Only a missing key means "not a cut"; a present key with any other value ("", null) is an invalid cut.
    if CUT_METADATA_KEY not in issue["metadata"]:
        return None
    raw = issue["metadata"][CUT_METADATA_KEY]
    if raw == FINAL_CUT:
        return FINAL_CUT
    number = slice_number(raw) if isinstance(raw, str) else None
    return number if number is not None else "invalid"


def cut_problems(issue: dict[str, Any]) -> list[str]:
    """Why a bead with release_cut metadata is not a valid cut bead: a task whose labels are release:X.Y.Z alone."""
    value = cut_value(issue)
    if value is None:
        return []
    problems: list[str] = []
    if issue["type"] != "task":
        problems.append(f"a cut bead is a task, not {issue['type'] or 'an untyped bead'}")
    if value == "invalid":
        problems.append(f"{CUT_METADATA_KEY} must be rc.N or {FINAL_CUT}")
    return problems + read_slice(issue["labels"], True)[1]


def valid_cut(issue: dict[str, Any]) -> int | str | None:
    value = cut_value(issue)
    if value is None or value == "invalid" or cut_problems(issue):
        return None
    return value


def slice_name(number: int | str) -> str:
    return FINAL_CUT if number == FINAL_CUT else f"rc.{number}"


class SliceLedger:
    def __init__(self, snapshot: dict[str, Any]):
        self.snapshot = snapshot
        self.by_id = {issue["id"]: issue for issue in snapshot["issues"]}

    def ancestors(self, issue_id: str) -> list[dict[str, Any]]:
        seen = {issue_id}
        found: list[dict[str, Any]] = []
        issue = self.by_id.get(issue_id)
        nxt = issue["parent"] if issue else None
        while nxt is not None and nxt not in seen:
            seen.add(nxt)
            parent = self.by_id.get(nxt)
            if parent is None:
                break
            found.append(parent)
            nxt = parent["parent"]
        return found

    def feature_root_above(self, issue_id: str) -> dict[str, Any] | None:
        return next((issue for issue in self.ancestors(issue_id) if issue["type"] in FEATURE_ROOT_TYPES), None)

    def nearest_epic(self, issue_id: str) -> dict[str, Any] | None:
        return next((issue for issue in self.ancestors(issue_id) if issue["type"] == "epic"), None)

    def cut_of(self, issue: dict[str, Any]) -> int | str | None:
        """The slice a valid cut bead cuts; a bead inside a feature root is never a cut."""
        return valid_cut(issue) if self.feature_root_above(issue["id"]) is None else None

    def cuts(self, number: int | str, release: str) -> list[dict[str, Any]]:
        return [issue for issue in self.snapshot["issues"] if self.cut_of(issue) == number and f"release:{release}" in issue["labels"]]

    def released_cut(self, number: int, release: str) -> str | None:
        """The closed cut bead of rc.N of release, when that slice is released."""
        cuts = self.cuts(number, release)
        return cuts[0]["id"] if len(cuts) == 1 and cuts[0]["status"] == "closed" else None

    def blocks(self, source: str) -> list[str]:
        return [edge["to"] for edge in self.snapshot["edges"] if edge["from"] == source and edge["type"] == "blocks"]

    def labelled(self, number: int, release: str) -> list[str]:
        """Beads whose labels literally include rc.N and release:<release>; cut metadata plays no part."""
        return [
            issue["id"]
            for issue in self.snapshot["issues"]
            if f"rc.{number}" in issue["labels"] and f"release:{release}" in issue["labels"]
        ]

    def release_only(self, release: str) -> list[str]:
        """Beads of release in no rc slice, valid cut beads aside: the final cut's own scope, normally empty."""
        return [
            issue["id"]
            for issue in self.snapshot["issues"]
            if self.cut_of(issue) is None
            and f"release:{release}" in issue["labels"]
            and not any(slice_number(label) is not None for label in issue["labels"])
        ]

    def slices_in_use(self, release: str) -> list[int]:
        used: set[int] = set()
        for issue in self.snapshot["issues"]:
            cut = self.cut_of(issue)
            if isinstance(cut, int) and f"release:{release}" in issue["labels"]:
                used.add(cut)
            if f"release:{release}" not in issue["labels"]:
                continue
            used.update(number for label in issue["labels"] if (number := slice_number(label)) is not None)
        return sorted(used)

    def previous(self, number: int | str, release: str) -> int | None:
        if number == FINAL_CUT:
            used = self.slices_in_use(release)
            return used[-1] if used else None
        return number - 1 if isinstance(number, int) and number > 1 else None

    def scope(self, number: int | str) -> dict[str, Any]:
        release = self.snapshot["current"]
        cuts = [issue["id"] for issue in self.cuts(number, release)]
        cut = cuts[0] if len(cuts) == 1 else None
        previous = self.previous(number, release)
        before = self.cuts(previous, release) if previous is not None else []
        predecessor = before[0]["id"] if len(before) == 1 else None
        scope = [target for target in self.blocks(cut) if target != predecessor] if cut else []
        labelled = self.labelled(number, release) if isinstance(number, int) else self.release_only(release)
        return {"cuts": cuts, "cut": cut, "predecessor": predecessor, "previous": previous, "scope": scope, "labelled": labelled}


def later_than(child: dict[str, Any], epic: dict[str, Any]) -> bool:
    if child["kind"] != "sliced":
        return False
    if epic["kind"] == "backlog":
        return True
    if epic["kind"] != "sliced":
        return False
    order = compare_versions(child["release"], epic["release"])
    return order > 0 or (order == 0 and child["slice"] > epic["slice"])


def finding(bead_id: str, rule: str, message: str, fix: str) -> dict[str, str]:
    return {"beadId": bead_id, "rule": rule, "message": message, "fix": fix}


def bead_findings(ledger: SliceLedger, issue: dict[str, Any], current: str | None, out: list[dict[str, str]]) -> None:
    issue_id = issue["id"]
    grammar: set[str] = set()
    for label in issue["labels"]:
        problem = label_problem(label)
        if problem is None:
            continue
        grammar.add(problem)
        out.append(finding(issue_id, "label-grammar", problem, f"bd label remove {issue_id} {label}"))
    is_open = issue["status"] != "closed"
    # Every open bead, cut beads included, belongs to release.current; checked before any cut-specific return.
    versions = [version for label in issue["labels"] if (version := release_version(label)) is not None]
    stale = next((version for version in versions if version != current), None) if current is not None else None
    if is_open and stale is not None:
        slice_label = next((label for label in issue["labels"] if slice_number(label) is not None), None)
        fix = (
            f"close the stale cut bead {issue_id}, or relabel it release:{current} (bd label remove {issue_id} release:{stale}; bd label add {issue_id} release:{current})"
            if cut_value(issue) is not None
            else f"move it to a slice of {current} (bd label remove {issue_id} {f'{slice_label},' if slice_label else ''}release:{stale}; bd label add {issue_id} rc.N,release:{current}; fix its cut edges) or close it"
        )
        out.append(finding(issue_id, "release-current", f"open bead in release {stale}, not release.current {current}", fix))
    cut = cut_value(issue)
    # Ancestry first: a bead inside a feature root carries no release label and is never a cut.
    root = ledger.feature_root_above(issue_id)
    if root is not None:
        labels = [label for label in issue["labels"] if is_release_label(label) and label_problem(label) is None]
        if labels:
            out.append(
                finding(
                    issue_id,
                    "feature-step",
                    f"inside feature {root['id']}, so it carries no release label: {', '.join(labels)}",
                    f"bd label remove {issue_id} {','.join(labels)}",
                )
            )
        if cut is not None:
            out.append(
                finding(
                    issue_id,
                    "cut",
                    f"invalid cut bead: inside feature {root['id']}, a bead is never a cut bead",
                    f"bd update {issue_id} --unset-metadata {CUT_METADATA_KEY}; a cut bead is a task outside every feature",
                )
            )
        return
    if cut is not None:
        for problem in cut_problems(issue):
            if problem not in grammar:
                out.append(
                    finding(
                        issue_id,
                        "cut",
                        f"invalid cut bead: {problem}",
                        f"a cut bead is a task with {CUT_METADATA_KEY}=rc.N or {FINAL_CUT} and the release:X.Y.Z label alone; repair it or bd update {issue_id} --unset-metadata {CUT_METADATA_KEY}",
                    )
                )
        return
    state, problems = read_slice(issue["labels"])
    structural = [problem for problem in problems if problem not in grammar]
    if is_open and structural:
        out.append(
            finding(
                issue_id,
                "slice",
                "; ".join(structural),
                f"leave one rc.N label plus release:X.Y.Z, or {BACKLOG_LABEL} alone (bd label remove / bd label add)",
            )
        )
    elif is_open and state["kind"] == "none" and issue["type"] in SLICED_TYPES:
        out.append(
            finding(
                issue_id,
                "slice",
                f"an open {issue['type']} needs one rc.N label plus release:X.Y.Z, or {BACKLOG_LABEL}",
                f"bd label add {issue_id} rc.N,release:{current or 'X.Y.Z'} (then bd dep add CUT {issue_id}), or bd label add {issue_id} {BACKLOG_LABEL}",
            )
        )
    if state["kind"] != "sliced":
        return
    released = ledger.released_cut(state["slice"], state["release"]) if is_open else None
    if released is not None:
        out.append(
            finding(
                issue_id,
                "released-slice",
                f"open bead in rc.{state['slice']} of {state['release']}, which is released: its cut {released} is closed",
                f"beads_slice move {issue_id} to a later slice (or backlog), or close it",
            )
        )
    epic = ledger.nearest_epic(issue_id)
    if epic is None:
        return
    epic_state, _ = read_slice(epic["labels"])
    if later_than(state, epic_state):
        epic_slice = f"rc.{epic_state['slice']}, {epic_state['release']}" if epic_state["kind"] == "sliced" else BACKLOG_LABEL
        fix = (
            f"beads_slice move {issue_id} to rc.{epic_state['slice']}, or move the epic first (raiseEpic)"
            if epic_state["kind"] == "sliced"
            else f"beads_slice move {issue_id} to backlog, or slice the epic {epic['id']} first (raiseEpic)"
        )
        out.append(
            finding(
                issue_id,
                "epic-order",
                f"slice rc.{state['slice']} ({state['release']}) is later than its epic {epic['id']} ({epic_slice})",
                fix,
            )
        )


def cut_create(number: int | str, release: str) -> str:
    title = f"Cut {release}" if number == FINAL_CUT else f"Cut {release}-rc.{number}"
    return f"bd create '{title}' -t task -l release:{release} --metadata '{{\"{CUT_METADATA_KEY}\":\"{slice_name(number)}\"}}'"


def cut_findings(ledger: SliceLedger, current: str, out: list[dict[str, str]]) -> None:
    # An rc ledger with release.current always plans a final cut, even with only backlog work.
    numbers: list[int | str] = [*ledger.slices_in_use(current), FINAL_CUT]
    for number in numbers:
        found = ledger.scope(number)
        name = slice_name(number)
        if not found["cuts"]:
            out.append(finding(f"cut:{name}", "cut", f"no cut bead for {name} of {current}", cut_create(number, current)))
            continue
        cut = found["cut"]
        if cut is None:
            out.append(
                finding(
                    found["cuts"][0],
                    "cut",
                    f"more than one cut bead for {name} of {current}: {', '.join(found['cuts'])}",
                    "keep one cut bead per slice; tell the maintainer",
                )
            )
            continue
        edges = set(found["scope"])
        labels = set(found["labelled"])
        for bead in found["labelled"]:
            if bead not in edges:
                out.append(finding(bead, "cut-scope", f"labelled {name} but cut {cut} has no edge to it", f"bd dep add {cut} {bead}"))
        for bead in found["scope"]:
            if bead not in labels:
                final = number == FINAL_CUT
                out.append(
                    finding(
                        bead,
                        "cut-scope",
                        f"final cut {cut} blocks on it but it belongs to an rc slice or to no part of {current}"
                        if final
                        else f"cut {cut} of {name} blocks on it but it is not labelled {name},release:{current}",
                        f"bd dep remove {cut} {bead}" if final else f"bd dep remove {cut} {bead}, or label it {name},release:{current}",
                    )
                )
        previous = found["previous"]
        if previous is None:
            continue
        predecessor = found["predecessor"]
        if predecessor is None:
            out.append(
                finding(
                    cut,
                    "cut-order",
                    f"cut {cut} of {name} has no single cut bead for rc.{previous} to depend on",
                    f"create or deduplicate the rc.{previous} cut bead, then bd dep add {cut} CUT_rc.{previous}",
                )
            )
            continue
        if predecessor not in ledger.blocks(cut):
            out.append(
                finding(
                    cut,
                    "cut-order",
                    f"cut {cut} of {name} does not depend on the rc.{previous} cut {predecessor}",
                    f"bd dep add {cut} {predecessor}",
                )
            )


def analyze_slices(snapshot: dict[str, Any]) -> list[dict[str, str]]:
    """Every release-slice finding of a ledger with release.model rc, in snapshot order."""
    ledger = SliceLedger(snapshot)
    current = snapshot.get("current")
    out: list[dict[str, str]] = []
    if current is None:
        out.append(
            finding(
                "release.current",
                "release-current",
                "release.current is not set, so no cut can be checked",
                "bd config set release.current X.Y.Z (the maintainer sets it)",
            )
        )
    for issue in snapshot["issues"]:
        bead_findings(ledger, issue, current, out)
    if current is not None:
        cut_findings(ledger, current, out)
    return out


def release_config(key: str, state: dict[str, Any]) -> str | None | dict[str, Any]:
    """The value of bd config get KEY --json, or the outcome that stops the check.

    A failed read is a fail when the store answered bd info earlier, else a warn; only a value read is a skip.
    """
    command = run_bd(["config", "get", key, "--json"], timeout_for(state))
    info = state.get("info_command")
    store_answered = info is not None and info.returncode == 0
    if command.timed_out:
        return timeout_result(command, store_reachable=store_answered)
    status = "fail" if store_answered else "warn"
    name = f"bd config get {key} --json"
    if command.returncode != 0:
        return result(status, f"{name} failed: {detail_error(command)}", name)
    try:
        kind, text = read_config(parse_json(command.stdout))
    except (TypeError, json.JSONDecodeError):
        return result(status, f"{name} returned unparseable JSON", name)
    if kind == "invalid":
        return result(status, f"{name} returned an unrecognized JSON shape, without a string value", name)
    return text


def check_release_slices(state: dict[str, Any]) -> dict[str, Any]:
    model = release_config("release.model", state)
    if isinstance(model, dict):
        return model
    if model != RC_MODEL:
        return result("skip", f"release.model is {model or 'unset'}; this ledger does not use release slices")
    current = release_config("release.current", state)
    if isinstance(current, dict):
        return current
    command = run_bd(["list", "--all", "--json", "--limit", "0"], timeout_for(state))
    name = command_text(command)
    if command.timed_out:
        return timeout_result(command, store_reachable=True)
    if command.returncode != 0:
        return result("fail", f"{name} failed: {detail_error(command)}", name)
    try:
        value = parse_json(command.stdout)
    except (TypeError, json.JSONDecodeError):
        return result("fail", f"{name} returned unparseable JSON", name)
    snapshot = snapshot_from(value, current)
    if isinstance(snapshot, str):
        return result("fail", snapshot, name)
    findings = analyze_slices(snapshot)
    if not findings:
        return result("pass", f"no release-slice findings among {len(snapshot['issues'])} beads")
    shown = "; ".join(f"{item['beadId']} [{item['rule']}] {item['message']}" for item in findings[:RELEASE_FINDINGS_SHOWN])
    return result("fail", f"{len(findings)} release-slice finding(s); first: {shown}", findings[0]["fix"])


CHECKS = {
    "bd-available": check_bd_available,
    "bd-version-supported": check_bd_version_supported,
    "store-reachable": check_store_reachable,
    "store-is-embedded": check_store_embedded,
    "actor-identity": check_actor_identity,
    "ready-work-readable": check_ready_work,
    "no-stale-lease-on-open-work": check_stale_leases,
    "remote-sync-configured": check_remote_sync,
    "release-slices": check_release_slices,
}


def summary(check_results: list[dict[str, Any]], elapsed_seconds: float | None = None) -> str:
    counts = dict.fromkeys(("pass", "warn", "fail", "skip"), 0)
    for check in check_results:
        counts[check["status"]] += 1
    parts = [f"{counts['pass']} pass", f"{counts['warn']} warn", f"{counts['fail']} fail"]
    if counts["skip"]:
        parts.append(f"{counts['skip']} skip")
    rendered = ", ".join(parts)
    if elapsed_seconds is not None:
        rendered += f", elapsed {elapsed_seconds:.2f}s"
    return rendered


def main() -> int:
    started = time.monotonic()
    parser = argparse.ArgumentParser(description="Run read-only Beads preflight checks")
    parser.add_argument("--json", action="store_true", dest="as_json")
    parser.add_argument("--only", help="comma-separated check ids")
    parser.add_argument("--include-slow", action="store_true", help="run the opt-in open-bead lease scan")
    parser.add_argument(
        "--timeout",
        type=float,
        default=DEFAULT_TIMEOUT_SECONDS,
        metavar="SECONDS",
        help=f"per-command timeout (default: {DEFAULT_TIMEOUT_SECONDS:g})",
    )
    parser.add_argument("--apply", action="store_true", help="report that no safe automatic fix exists")
    args = parser.parse_args()
    if not math.isfinite(args.timeout) or args.timeout <= 0:
        parser.error("--timeout must be a finite number greater than zero")

    selected = list(CHECK_IDS)
    if args.only is not None:
        selected = [item.strip() for item in args.only.split(",") if item.strip()]
        unknown = [item for item in selected if item not in CHECKS]
        if unknown:
            parser.error(f"unknown check id(s): {', '.join(unknown)}")
    state: dict[str, Any] = {
        "timeout_seconds": args.timeout,
        "run_stale_leases": args.include_slow
        or (args.only is not None and "no-stale-lease-on-open-work" in selected),
    }
    checks: list[dict[str, Any]] = []
    for check_id in selected:
        checked = CHECKS[check_id](state)
        checks.append({"id": check_id, **checked})
    report = {
        "ok": not any(check["status"] == "fail" for check in checks),
        "summary": summary(checks, time.monotonic() - started),
        "checks": checks,
    }
    if args.as_json:
        print(json.dumps(report, separators=(",", ":")))
        if args.apply:
            print("No beads check has a safe automatic fix; --apply performed no mutation.", file=sys.stderr)
    else:
        for check in checks:
            fix = f"; fix: {check['fix']}" if check["fix"] else ""
            print(f"{check['id']:<30} {check['status'].upper():<5} {check['detail']}{fix}")
        print(f"Summary: {report['summary']}")
        if args.apply:
            print("No beads check has a safe automatic fix; --apply performed no mutation.")
    return 0 if report["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
