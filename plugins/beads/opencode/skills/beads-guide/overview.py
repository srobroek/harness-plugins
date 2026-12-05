#!/usr/bin/env python3
"""Read-only overview of a Beads ledger: what needs the user, which agents work on
what, what is blocked, a Mermaid map of epics, features and tasks, and one card per
feature.

Usage: overview.py [SCOPE] [--type T] [--label L ...] [--steps] [--closed]
                   [--stale HOURS] [--max-nodes N] [--no-prs] [--actor A]
                   [--json | --compact [--limit N] | --map]

The default output is Markdown with the Mermaid map (`--map` forces it). `--json` prints
the whole result; `--compact` prints one-line JSON for an agent to summarise: no map,
no empty fields, at most `--limit` entries per list, with `more` counting the rest.

SCOPE is `current` (default), `epics`, `all` or a bead id. `current` is the epic of
the bead this actor holds in progress, else the bead named by a `<harness>/agent/<id>`
branch. The script reads `bd --readonly export`, git refs and, unless --no-prs, one
`gh pr list` or `glab mr list` call. It never writes to the ledger.

Exit codes: 0 overview printed, 2 usage or read error, 3 no current epic found
(the printed text lists the open epics).
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import re
import shutil
import signal
import subprocess
import sys
from dataclasses import dataclass, field
from typing import Any

STEP_ORDER = ("design", "tests", "implement", "docs", "review", "signoff", "deliver")
STEP_LABEL = re.compile(r"^feature:([a-z][a-z0-9-]*)$")
AGENT_BRANCH = re.compile(r"(?:^|/)agent/(?P<id>[A-Za-z0-9][A-Za-z0-9._-]*)$")
CONTROL = re.compile(r"[\x00-\x1f\x7f]")
MERMAID_ENTITY = {"&": "#amp;", '"': "#quot;", "<": "#lt;", ">": "#gt;", "|": "#124;", "`": "#96;", "#": "#35;"}
MERMAID_UNSAFE = re.compile("[" + re.escape("".join(MERMAID_ENTITY)) + "]")
DEFAULT_STALE_HOURS = 2.0
DEFAULT_MAX_NODES = 60
RECENT_HOURS = 24
BD_TIMEOUT = 120.0
FORGE_TIMEOUT = 5.0
TASKS_SHOWN = 8
INACTIVE_SHOWN = 8
TITLE_MAX = 48
TABLE_TITLE_MAX = 72

ICON = {
    "closed": "✓",
    "in_progress": "◐",
    "blocked": "●",
    "needs_you": "◆",
    "deferred": "❄",
    "stale": "⚠",
    "open": "○",
}


# --------------------------------------------------------------------------- io


_CHILD: subprocess.Popen[str] | None = None


def run(args: list[str], timeout: float) -> subprocess.CompletedProcess[str] | None:
    """Run a read command; None when the binary is missing or the call times out."""
    global _CHILD
    try:
        child = subprocess.Popen(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, errors="replace")
    except FileNotFoundError:
        return None
    _CHILD = child
    try:
        stdout, stderr = child.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        child.kill()
        child.communicate()
        return None
    finally:
        _CHILD = None
    return subprocess.CompletedProcess(args, child.returncode, stdout, stderr)


def terminate(signum: int, _frame: Any) -> None:
    """On SIGTERM (a cancelled tool call), end the running `bd` or forge call too, then exit."""
    child = _CHILD
    if child is not None and child.poll() is None:
        child.kill()
    raise SystemExit(128 + signum)


def load_export(timeout: float = BD_TIMEOUT) -> list[dict[str, Any]]:
    result = run(["bd", "--readonly", "export"], timeout)
    if result is None:
        raise RuntimeError("bd export did not run: bd is not on PATH or timed out")
    if result.returncode != 0:
        raise RuntimeError(f"bd export failed: {(result.stderr or result.stdout).strip()[:300]}")
    rows = []
    for line in result.stdout.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            row = json.loads(line)
        except json.JSONDecodeError as error:
            raise RuntimeError(f"bd export: a line is not JSON ({error})") from error
        if row.get("_type", "issue") == "issue" and isinstance(row.get("id"), str):
            rows.append(row)
    return rows


def git_lines(args: list[str]) -> list[str]:
    result = run(["git", *args], 10.0)
    if result is None or result.returncode != 0:
        return []
    return [line.strip() for line in result.stdout.splitlines() if line.strip()]


@dataclass
class GitView:
    """What git says about this checkout: its branch, agent branches and the repo name."""

    branch: str | None = None
    agent_branches: dict[str, str] = field(default_factory=dict)  # bead id -> branch
    repo: str = ""
    remote_url: str = ""


def read_git() -> GitView:
    view = GitView()
    head = git_lines(["rev-parse", "--abbrev-ref", "HEAD"])
    view.branch = head[0] if head and head[0] != "HEAD" else None
    view.remote_url = (git_lines(["remote", "get-url", "origin"]) or [""])[0]
    top = (git_lines(["rev-parse", "--show-toplevel"]) or [""])[0]
    view.repo = repo_name(view.remote_url, top)
    refs = git_lines(["for-each-ref", "--format=%(refname)", "refs/heads", "refs/remotes"])
    view.agent_branches = agent_branches(refs)
    return view


def repo_name(remote_url: str, toplevel: str) -> str:
    if remote_url:
        name = remote_url.rstrip("/").rsplit("/", 1)[-1].rsplit(":", 1)[-1]
        return name.removesuffix(".git")
    return os.path.basename(toplevel) if toplevel else ""


def agent_branches(refs: list[str]) -> dict[str, str]:
    """Map bead id to the branch that names it; a local branch wins over a remote one."""
    found: dict[str, str] = {}
    for ref in refs:
        local = ref.startswith("refs/heads/")
        if local:
            name = ref[len("refs/heads/"):]
        elif ref.startswith("refs/remotes/"):
            name = ref[len("refs/remotes/"):].split("/", 1)[-1]
        else:
            continue
        match = AGENT_BRANCH.search(name)
        if match is None or name.endswith("/HEAD"):
            continue
        bead = match.group("id")
        if local or bead not in found:
            found[bead] = name
    return found


def branch_bead(branch: str | None) -> str | None:
    if not branch:
        return None
    match = AGENT_BRANCH.search(branch)
    return match.group("id") if match else None


@dataclass
class PrLookup:
    prs: dict[str, dict[str, Any]] = field(default_factory=dict)  # branch -> {number, url, draft}
    note: str | None = None


def lookup_prs(remote_url: str, branches: set[str], enabled: bool) -> PrLookup:
    """One forge call for open PRs; skipped when disabled, unneeded or unavailable."""
    if not enabled:
        return PrLookup(note="PR lookup off (--no-prs)")
    if not branches:
        return PrLookup()
    if "github.com" in remote_url:
        tool, args = "gh", ["gh", "pr", "list", "--state", "open", "--limit", "200", "--json", "number,headRefName,url,isDraft"]
    elif "gitlab" in remote_url:
        tool, args = "glab", ["glab", "mr", "list", "--per-page", "100", "--output", "json"]
    else:
        return PrLookup(note="PR lookup skipped: origin is neither GitHub nor GitLab")
    if shutil.which(tool) is None:
        return PrLookup(note=f"PR lookup skipped: {tool} is not on PATH")
    result = run(args, FORGE_TIMEOUT)
    if result is None:
        return PrLookup(note=f"PR lookup skipped: {tool} did not answer within {FORGE_TIMEOUT:g} s")
    if result.returncode != 0:
        return PrLookup(note=f"PR lookup skipped: {tool} failed")
    try:
        items = json.loads(result.stdout or "[]")
    except json.JSONDecodeError:
        return PrLookup(note=f"PR lookup skipped: {tool} printed no JSON")
    return PrLookup(prs=parse_prs(items, tool))


def parse_prs(items: Any, tool: str) -> dict[str, dict[str, Any]]:
    prs: dict[str, dict[str, Any]] = {}
    if not isinstance(items, list):
        return prs
    for item in items:
        if not isinstance(item, dict):
            continue
        if tool == "gh":
            branch, number, url, draft = item.get("headRefName"), item.get("number"), item.get("url"), item.get("isDraft")
        else:
            branch, number, url, draft = item.get("source_branch"), item.get("iid"), item.get("web_url"), item.get("draft")
        if isinstance(branch, str) and isinstance(number, int):
            prs[branch] = {"number": number, "url": url if isinstance(url, str) else None, "draft": draft is True, "sigil": "#" if tool == "gh" else "!"}
    return prs


# ---------------------------------------------------------------------- helpers


def parse_time(value: Any) -> dt.datetime | None:
    if not isinstance(value, str) or not value:
        return None
    try:
        parsed = dt.datetime.fromisoformat(value)
    except ValueError:
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=dt.UTC)


def ago(then: dt.datetime | None, now: dt.datetime) -> str:
    if then is None:
        return "?"
    seconds = max(0, int((now - then).total_seconds()))
    if seconds < 60:
        return f"{seconds}s"
    if seconds < 3600:
        return f"{seconds // 60}m"
    if seconds < 172800:
        return f"{seconds // 3600}h"
    return f"{seconds // 86400}d"


def metadata_of(row: dict[str, Any]) -> dict[str, Any]:
    value = row.get("metadata")
    if isinstance(value, str):
        try:
            value = json.loads(value)
        except json.JSONDecodeError:
            return {}
    return value if isinstance(value, dict) else {}


def clean(text: Any, limit: int | None = TITLE_MAX) -> str:
    value = CONTROL.sub(" ", str(text if text is not None else "")).strip()
    value = re.sub(r"\s+", " ", value)
    if limit is not None and len(value) > limit:
        value = value[: limit - 1].rstrip() + "…"
    return value


def md(text: Any, limit: int | None = TITLE_MAX) -> str:
    """Text safe inside Markdown prose and table cells."""
    value = clean(text, limit)
    value = value.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
    value = value.replace("\\", "\\\\").replace("|", "\\|")
    value = re.sub(r"([`*\[\]~])", r"\\\1", value)
    return re.sub(r"(?<![A-Za-z0-9])_|_(?![A-Za-z0-9])", r"\\_", value)


def code(text: Any) -> str:
    value = clean(text, None).replace("`", "'")
    return f"`{value}`"


def mermaid_text(text: Any, limit: int | None = TITLE_MAX) -> str:
    """Text safe inside a quoted Mermaid node label."""
    # One pass, so a literal `#quot;` in a title stays literal: its `#` is encoded too.
    return MERMAID_UNSAFE.sub(lambda match: MERMAID_ENTITY[match.group()], clean(text, limit))


# ----------------------------------------------------------------------- ledger


class MalformedHierarchy(RuntimeError):
    """Parent links that loop back on themselves, so no bead above them can be classified."""


class Ledger:
    """Rows of `bd export` with parent, step and blocking structure."""

    def __init__(self, rows: list[dict[str, Any]]):
        self.rows: dict[str, dict[str, Any]] = {row["id"]: row for row in rows}
        self.parent: dict[str, str] = {}
        self.children: dict[str, list[str]] = {}
        self.blockers: dict[str, list[str]] = {}  # bead -> beads it waits on
        self.blocking: dict[str, list[str]] = {}  # bead -> beads waiting on it
        for row in rows:
            for dep in row.get("dependencies") or []:
                if not isinstance(dep, dict):
                    continue
                src, dst, kind = dep.get("issue_id", row["id"]), dep.get("depends_on_id"), dep.get("type", "blocks")
                if not isinstance(dst, str) or src != row["id"]:
                    continue
                if kind == "parent-child":
                    self.parent[src] = dst
                    self.children.setdefault(dst, []).append(src)
                elif kind in ("blocks", "conditional-blocks", "waits-for"):
                    self.blockers.setdefault(src, []).append(dst)
                    self.blocking.setdefault(dst, []).append(src)
            if row["id"] not in self.parent and isinstance(row.get("parent"), str) and row["parent"]:
                self.parent[row["id"]] = row["parent"]
                self.children.setdefault(row["parent"], []).append(row["id"])
        for kids in self.children.values():
            kids.sort(key=natural_key)
        self._kind: dict[str, str] = {}

    def status(self, bead: str) -> str:
        return str(self.rows.get(bead, {}).get("status", "open"))

    def is_open(self, bead: str) -> bool:
        return bead in self.rows and self.status(bead) != "closed"

    def labels(self, bead: str) -> list[str]:
        value = self.rows.get(bead, {}).get("labels") or []
        return [label for label in value if isinstance(label, str)]

    def step_name(self, bead: str) -> str | None:
        for label in self.labels(bead):
            match = STEP_LABEL.match(label)
            if match:
                return match.group(1)
        return None

    def kind(self, bead: str) -> str:
        """epic, feature, step, gate or task."""
        if bead in self._kind:
            return self._kind[bead]
        # A step's kind depends on its parent's, so walk up first, without recursion: a deep
        # chain of step-labelled beads must not hit the recursion limit. Classify top down.
        chain, seen, node = [bead], {bead}, bead
        while self._needs_parent_kind(node):
            parent = self.parent[node]
            if parent in self._kind:
                break
            if parent in seen:
                loop = [*chain[chain.index(parent) :], parent]
                raise MalformedHierarchy(f"malformed hierarchy: parent links form a cycle: {' -> '.join(loop)}")
            chain.append(parent)
            seen.add(parent)
            node = parent
        for each in reversed(chain):
            self._kind[each] = self._classify(each)
        return self._kind[bead]

    def _needs_parent_kind(self, bead: str) -> bool:
        """Whether _classify reads the parent's kind for this bead: the step test."""
        issue_type = self.rows.get(bead, {}).get("issue_type")
        if issue_type in ("gate", "epic", "feature"):
            return False
        if issue_type == "molecule" and any(self.is_step_of(child, bead) for child in self.children.get(bead, [])):
            return False
        parent = self.parent.get(bead)
        return parent is not None and parent in self.rows and self.step_name(bead) is not None

    def _classify(self, bead: str) -> str:
        row = self.rows.get(bead, {})
        issue_type = row.get("issue_type")
        if issue_type == "gate":
            found = "gate"
        elif issue_type == "epic":
            found = "epic"
        elif issue_type == "feature" or (issue_type == "molecule" and any(self.is_step_of(child, bead) for child in self.children.get(bead, []))):
            found = "feature"
        elif self.parent.get(bead) is not None and self.step_name(bead) is not None and self.parent_is_feature(bead):
            found = "step"
        else:
            found = "task"
        return found

    def is_step_of(self, child: str, root: str) -> bool:
        name = self.step_name(child)
        return name is not None and child == f"{root}.{name}"

    def parent_is_feature(self, bead: str) -> bool:
        parent = self.parent.get(bead)
        return parent is not None and parent in self.rows and self.kind(parent) == "feature"

    def ancestors(self, bead: str) -> list[str]:
        chain, seen, node = [], {bead}, bead
        while node in self.parent and self.parent[node] not in seen:
            node = self.parent[node]
            seen.add(node)
            chain.append(node)
        return chain

    def nearest(self, bead: str, kinds: tuple[str, ...]) -> str | None:
        for node in [bead, *self.ancestors(bead)]:
            if node in self.rows and self.kind(node) in kinds:
                return node
        return None

    def descendants(self, root: str) -> list[str]:
        found, frontier, seen = [], [root], {root}
        while frontier:
            nxt = []
            for node in frontier:
                for child in self.children.get(node, []):
                    if child not in seen:
                        seen.add(child)
                        found.append(child)
                        nxt.append(child)
            frontier = nxt
        return found

    def step_of(self, bead: str) -> str | None:
        """The molecule step a bead belongs to: itself, or the step above it."""
        for node in [bead, *self.ancestors(bead)]:
            if node in self.rows and self.kind(node) == "step":
                return self.step_name(node)
        return None

    def steps(self, feature: str) -> list[str]:
        found = [child for child in self.children.get(feature, []) if self.kind(child) == "step"]
        return sorted(found, key=lambda bead: (step_rank(self.step_name(bead)), natural_key(bead)))

    def step_bead(self, feature: str, name: str) -> str | None:
        for bead in self.steps(feature):
            if self.step_name(bead) == name:
                return bead
        return None

    def open_blockers(self, bead: str) -> list[str]:
        """Blockers not closed; one the export does not hold, such as an `external:` ref, counts as open."""
        return [dst for dst in self.blockers.get(bead, []) if dst not in self.rows or self.is_open(dst)]

    def external_blockers(self, bead: str) -> list[str]:
        """Open blockers that are not the bead's own molecule pipeline or its own feature's gate."""
        found = []
        for dst in self.open_blockers(bead):
            if self.kind(dst) == "gate" and self.nearest(dst, ("feature",)) == self.nearest(bead, ("feature",)):
                continue
            if self.kind(bead) == "step" and self.kind(dst) == "step" and self.parent.get(bead) == self.parent.get(dst):
                continue
            found.append(dst)
        return found


def natural_key(text: str) -> list[Any]:
    return [int(part) if part.isdigit() else part for part in re.split(r"(\d+)", text)]


def step_rank(name: str | None) -> int:
    return STEP_ORDER.index(name) if name in STEP_ORDER else len(STEP_ORDER)


# ------------------------------------------------------------------------ model


@dataclass
class Options:
    scope: str = "current"
    types: list[str] = field(default_factory=list)
    labels: list[str] = field(default_factory=list)
    steps: bool = False
    closed: bool = False
    stale_hours: float = DEFAULT_STALE_HOURS
    max_nodes: int = DEFAULT_MAX_NODES
    actor: str | None = None
    # The same session's actor from before actors named the host; its claims still pick the current epic.
    legacy_actor: str | None = None


class NoCurrentEpic(Exception):
    def __init__(self, message: str, epics: list[dict[str, Any]]):
        super().__init__(message)
        self.epics = epics


def current_roots(ledger: Ledger, actor: str | None, branch: str | None, legacy: str | None = None) -> list[str]:
    """A claim under an epic wins, then the branch's epic, then a claim outside any epic; empty when none."""
    claimed: list[str] = []
    loose: list[str] = []
    holders = {a for a in (actor, legacy) if a}
    for bead, row in ledger.rows.items():
        if not holders or row.get("status") != "in_progress" or row.get("assignee") not in holders:
            continue
        epic = ledger.nearest(bead, ("epic",))
        found, root = (claimed, epic) if epic is not None else (loose, [bead, *ledger.ancestors(bead)][-1])
        if root not in found:
            found.append(root)
    named = branch_bead(branch)
    from_branch = []
    if named is not None and named in ledger.rows:
        from_branch = [ledger.nearest(named, ("epic",)) or [named, *ledger.ancestors(named)][-1]]
    for roots in (claimed, from_branch, loose):
        if roots:
            return sorted(roots, key=natural_key)
    return []


def resolve_scope(ledger: Ledger, opts: Options, branch: str | None) -> tuple[str, list[str] | None]:
    """The scope label and its root beads; None roots means the whole ledger."""
    scope = opts.scope
    if scope == "all":
        return "all", None
    if scope == "epics":
        return "epics", sorted((b for b in ledger.rows if ledger.kind(b) == "epic" and ledger.is_open(b)), key=natural_key)
    if scope != "current":
        if scope not in ledger.rows:
            raise ValueError(f"no bead {scope} in this ledger")
        return scope, [scope]
    roots = current_roots(ledger, opts.actor, branch, opts.legacy_actor)
    if roots:
        return "current: " + ", ".join(roots), roots
    open_epics = [
        {"id": b, "title": ledger.rows[b].get("title", ""), "status": ledger.status(b)}
        for b in sorted(ledger.rows, key=natural_key)
        if ledger.kind(b) == "epic" and ledger.is_open(b)
    ]
    who = f"actor {opts.actor} holds no bead in progress" if opts.actor else "no actor is set"
    where = f"branch {branch} names no bead" if branch else "HEAD is on no branch"
    raise NoCurrentEpic(f"No current epic: {who}, and {where}.", open_epics)


def in_scope(ledger: Ledger, roots: list[str] | None) -> list[str]:
    if roots is None:
        return sorted(ledger.rows, key=natural_key)
    found: list[str] = []
    seen: set[str] = set()
    for root in roots:
        for bead in [root, *ledger.descendants(root)]:
            if bead not in seen:
                seen.add(bead)
                found.append(bead)
    return found


def freshness(row: dict[str, Any], now: dt.datetime, stale_hours: float) -> dict[str, Any]:
    """Lease age when this machine holds the lease, else the last update marked `~`."""
    lease = parse_time(row.get("lease_expires_at"))
    if lease is not None:
        beat = parse_time(row.get("heartbeat_at")) or parse_time(row.get("started_at"))
        stale = lease <= now
        text = f"{ago(beat, now)} ago"
        if stale:
            text += f", lease expired {ago(lease, now)} ago"
        return {"source": "lease", "age": ago(beat, now), "stale": stale, "text": text}
    updated = parse_time(row.get("updated_at"))
    stale = updated is not None and (now - updated).total_seconds() > stale_hours * 3600
    return {"source": "updated", "age": ago(updated, now), "stale": stale, "text": f"~{ago(updated, now)} ago"}


def gate_waiting(ledger: Ledger, gate: str) -> bool:
    """A human gate waits on the user once its own blockers and everything else its dependents wait on are done."""
    if ledger.open_blockers(gate):
        return False
    for dependent in ledger.blocking.get(gate, []):
        if not ledger.is_open(dependent):
            continue
        if any(other != gate for other in ledger.open_blockers(dependent)):
            return False
    return True


def gate_since(ledger: Ledger, gate: str) -> dt.datetime | None:
    times = [parse_time(ledger.rows[gate].get("created_at"))]
    for dependent in ledger.blocking.get(gate, []):
        for other in ledger.blockers.get(dependent, []):
            if other != gate and other in ledger.rows:
                times.append(parse_time(ledger.rows[other].get("closed_at")))
    known = [t for t in times if t is not None]
    return max(known) if known else None


@dataclass
class View:
    """One overview run: the ledger, the options and what the sections share."""

    ledger: Ledger
    opts: Options
    git: GitView
    prs: PrLookup
    now: dt.datetime
    claims: dict[str, dict[str, Any]] = field(default_factory=dict)
    waiting_gates: set[str] = field(default_factory=set)

    def branch_for(self, bead: str) -> str | None:
        for node in [bead, *self.ledger.ancestors(bead)]:
            if node in self.git.agent_branches:
                return self.git.agent_branches[node]
        return None

    def pr_for(self, branch: str | None) -> dict[str, Any] | None:
        return self.prs.prs.get(branch) if branch else None


def collect_claims(view: View, visible: list[str]) -> None:
    for bead in visible:
        row = view.ledger.rows[bead]
        if row.get("status") == "in_progress" and row.get("assignee"):
            view.claims[bead] = freshness(row, view.now, view.opts.stale_hours)


def needs_you_items(view: View, scoped: list[str]) -> list[dict[str, Any]]:
    """Open human gates whose other blockers are done; records them in view.waiting_gates."""
    ledger, items = view.ledger, []
    for bead in scoped:
        row = ledger.rows[bead]
        if ledger.kind(bead) != "gate" or not ledger.is_open(bead):
            continue
        if row.get("await_type") not in (None, "", "human") or not gate_waiting(ledger, bead):
            continue
        view.waiting_gates.add(bead)
        feature = ledger.nearest(bead, ("feature",))
        items.append({
            "gate": bead,
            "feature": feature,
            "title": ledger.rows[feature].get("title", "") if feature else row.get("title", ""),
            "waits_on": "human sign-off" if bead.endswith(".gate-signoff") else clean(row.get("title") or "human gate", 80),
            "resolve": f"bd gate resolve {bead}",
            "since": ago(gate_since(ledger, bead), view.now),
        })
    return items


def agent_items(view: View) -> list[dict[str, Any]]:
    ledger, items = view.ledger, []
    for bead, fresh in view.claims.items():
        row = ledger.rows[bead]
        kind = ledger.kind(bead)
        branch = view.branch_for(bead)
        items.append({
            "actor": row.get("assignee"),
            "bead": bead,
            "title": row.get("title", ""),
            "kind": kind,
            "step": ledger.step_of(bead) or (current_step(ledger, bead) if kind == "feature" else None),
            "freshness": fresh,
            "branch": branch,
            "pr": view.pr_for(branch),
        })
    items.sort(key=lambda a: (str(a["actor"]), natural_key(a["bead"])))
    return items


def dependency_blocks(ledger: Ledger, visible: list[str]) -> list[dict[str, Any]]:
    """One row per feature (or loose bead) that waits on a bead outside it."""
    waiting: dict[str, dict[str, set[str]]] = {}
    for bead in visible:
        if not ledger.is_open(bead) or ledger.kind(bead) == "gate":
            continue
        home = ledger.nearest(bead, ("feature",))
        outside = [dst for dst in ledger.external_blockers(bead) if home is None or ledger.nearest(dst, ("feature",)) != home]
        if outside:
            entry = waiting.setdefault(home or bead, {"by": set(), "beads": set()})
            entry["by"].update(outside)
            entry["beads"].add(bead)
    return [
        {
            "bead": owner,
            "title": ledger.rows[owner].get("title", ""),
            "why": "blocking dependency",
            "by": sorted(waiting[owner]["by"], key=natural_key),
            "unknown": sorted((b for b in waiting[owner]["by"] if b not in ledger.rows), key=natural_key),
            "waiting": sorted((b for b in waiting[owner]["beads"] if b != owner), key=natural_key),
        }
        for owner in sorted(waiting, key=natural_key)
    ]


def status_blocks(view: View, visible: list[str], listed: set[str]) -> list[dict[str, Any]]:
    """Beads marked blocked that the dependency rows do not list, stale claims and deferred beads."""
    ledger, items = view.ledger, []
    for bead in visible:
        if not ledger.is_open(bead) or ledger.kind(bead) == "gate":
            continue
        row = ledger.rows[bead]
        base = {"bead": bead, "title": row.get("title", ""), "by": []}
        if row.get("status") == "blocked" and bead not in listed:
            items.append({**base, "why": "marked blocked"})
        if bead in view.claims and view.claims[bead]["stale"]:
            items.append({**base, "why": "stale claim", "actor": row.get("assignee"), "freshness": view.claims[bead]})
        if row.get("status") == "deferred":
            until = parse_time(row.get("defer_until"))
            items.append({**base, "why": "deferred", "until": until.date().isoformat() if until else None})
    return items


def feature_groups(view: View, visible: list[str], big: bool) -> list[dict[str, Any]]:
    """Feature cards grouped by epic; a big scope keeps only active features as cards."""
    ledger = view.ledger
    groups: dict[str, dict[str, Any]] = {}
    for feature in (b for b in visible if ledger.kind(b) == "feature"):
        card = feature_card(ledger, feature, view.claims, view.waiting_gates, view.branch_for, view.pr_for, view.opts.closed)
        epic = ledger.nearest(feature, ("epic",))
        group = groups.setdefault(epic or "", {"epic": epic, "title": ledger.rows[epic].get("title", "") if epic else "", "cards": [], "inactive": [], "done": [], "progress": None})
        if not big or card["active"]:
            group["cards"].append(card)
        else:
            group["done" if card["state"] == "closed" else "inactive"].append(card["id"])
    for group in groups.values():
        if group["epic"]:
            kids = [c for c in ledger.children.get(group["epic"], []) if ledger.kind(c) == "feature"]
            group["progress"] = [sum(1 for c in kids if not ledger.is_open(c)), len(kids)]
    return list(groups.values())


def recent_items(view: View, scoped: list[str]) -> list[dict[str, Any]]:
    ledger, found = view.ledger, []
    for bead in scoped:
        row = ledger.rows[bead]
        closed = parse_time(row.get("closed_at"))
        if row.get("status") != "closed" or closed is None or ledger.kind(bead) == "gate":
            continue
        if (view.now - closed).total_seconds() <= RECENT_HOURS * 3600:
            found.append((closed, {"bead": bead, "title": row.get("title", ""), "ago": ago(closed, view.now), "by": row.get("assignee") or row.get("closed_by")}))
    found.sort(key=lambda pair: pair[0], reverse=True)
    return [item for _, item in found]


def tally(view: View, scoped: list[str], blocked: list[dict[str, Any]], needs_you: int) -> dict[str, int]:
    ledger = view.ledger
    counted = [b for b in scoped if ledger.kind(b) in ("feature", "task")]
    blocked_ids = {b for item in blocked if item["why"] in ("blocking dependency", "marked blocked") for b in [item["bead"], *item.get("waiting", [])]}
    return {
        "epics": sum(1 for b in scoped if ledger.kind(b) == "epic"),
        "features": sum(1 for b in counted if ledger.kind(b) == "feature"),
        "tasks": sum(1 for b in counted if ledger.kind(b) == "task"),
        "closed": sum(1 for b in counted if ledger.status(b) == "closed"),
        "in_progress": sum(1 for b in counted if ledger.status(b) == "in_progress"),
        "blocked": sum(1 for b in counted if b in blocked_ids),
        "needs_you": needs_you,
        "deferred": sum(1 for b in counted if ledger.status(b) == "deferred"),
        "stale": sum(1 for f in view.claims.values() if f["stale"]),
    }


def build(ledger: Ledger, opts: Options, git: GitView, prs: PrLookup, now: dt.datetime) -> dict[str, Any]:
    label, roots = resolve_scope(ledger, opts, git.branch)
    scoped = in_scope(ledger, roots)
    visible = [b for b in scoped if opts.closed or ledger.is_open(b)]
    view = View(ledger, opts, git, prs, now)
    collect_claims(view, visible)
    needs_you = needs_you_items(view, scoped)
    dependencies = dependency_blocks(ledger, visible)
    listed = {b for item in dependencies for b in [item["bead"], *item["waiting"]]}
    blocked = dependencies + status_blocks(view, visible, listed)
    result: dict[str, Any] = {
        "repo": git.repo,
        "generated_at": now.strftime("%Y-%m-%d %H:%MZ"),
        "scope": label,
        "roots": roots,
        "counts": tally(view, scoped, blocked, len(needs_you)),
        "needs_you": needs_you,
        "agents": agent_items(view),
        "blocked": blocked,
        "feature_groups": feature_groups(view, visible, roots is None or opts.scope == "epics"),
        "other": [row_view(ledger, b, view.claims, now) for b in visible if ledger.kind(b) == "task" and ledger.nearest(b, ("feature",)) is None],
        "recently_done": recent_items(view, scoped),
        "notes": [n for n in [prs.note] if n],
    }
    if opts.types or opts.labels:
        result["filtered"] = flat_list(ledger, visible, opts, view.claims, now)
    else:
        diagrams, notes = diagrams_for(ledger, set(visible), opts, view.claims, view.waiting_gates)
        result["diagrams"] = diagrams
        result["notes"].extend(notes)
    return result


def current_step(ledger: Ledger, feature: str) -> str | None:
    steps = ledger.steps(feature)
    for bead in steps:
        if ledger.status(bead) == "in_progress":
            return ledger.step_name(bead)
    for bead in steps:
        if ledger.is_open(bead):
            return ledger.step_name(bead)
    return None


def feature_card(ledger: Ledger, feature: str, claims: dict[str, dict[str, Any]], waiting_gates: set[str], branch_for, pr_for, closed: bool = False) -> dict[str, Any]:
    row = ledger.rows[feature]
    family = [feature, *ledger.descendants(feature)]
    strip = []
    for step in ledger.steps(feature):
        name = ledger.step_name(step)
        gate = next((g for g in ledger.open_blockers(step) if g in waiting_gates), None)
        if not ledger.is_open(step):
            state = "closed"
        elif gate is not None:
            state = "needs_you"
        elif step_state(ledger, step) == "in_progress":
            state = "in_progress"
        elif ledger.external_blockers(step) or ledger.status(step) == "blocked":
            state = "blocked"
        else:
            state = "open"
        strip.append({"step": name, "state": state})
    implement = ledger.step_bead(feature, "implement")
    task_ids = list(ledger.children.get(implement, [])) if implement else []
    if not ledger.steps(feature):
        task_ids = [c for c in ledger.children.get(feature, []) if ledger.kind(c) == "task"]
    task_ids = [t for t in task_ids if ledger.kind(t) == "task"]
    tasks_done = sum(1 for t in task_ids if not ledger.is_open(t))
    tasks = [{"bead": t, "title": ledger.rows[t].get("title", ""), "status": ledger.status(t)} for t in task_ids if closed or ledger.is_open(t)]
    review = ledger.step_bead(feature, "review")
    findings = [{"bead": f, "title": ledger.rows[f].get("title", "")} for f in (ledger.children.get(review, []) if review else []) if ledger.is_open(f)]
    review_pass = metadata_of(ledger.rows[review]).get("review_pass") if review else None
    held = [b for b in family if b in claims]
    claim_bead = feature if feature in claims else (held[0] if held else None)
    agent = None
    if claim_bead is not None:
        branch = branch_for(claim_bead)
        agent = {"actor": ledger.rows[claim_bead].get("assignee"), "bead": claim_bead, "freshness": claims[claim_bead], "branch": branch, "pr": pr_for(branch)}
    blocked_by = sorted({dst for b in family if ledger.is_open(b) for dst in ledger.external_blockers(b) if dst not in family}, key=natural_key)
    unblocks = sorted({src for b in family for src in ledger.blocking.get(b, []) if src not in family and ledger.is_open(src) and ledger.kind(src) != "gate"}, key=natural_key)
    gates = [g for g in family if g in waiting_gates]
    stale = any(claims[b]["stale"] for b in held)
    if not ledger.is_open(feature):
        state = "closed"
    elif gates:
        state = "needs_you"
    elif blocked_by or ledger.status(feature) == "blocked":
        state = "blocked"
    elif held or ledger.status(feature) == "in_progress" or any(ledger.status(b) == "in_progress" for b in family):
        state = "in_progress"
    else:
        state = "open"
    started = any(s["state"] in ("closed", "in_progress") for s in strip) or ledger.status(feature) == "in_progress"
    return {
        "id": feature,
        "title": row.get("title", ""),
        "state": state,
        "stale": stale,
        "active": state in ("in_progress", "blocked", "needs_you") or stale or (started and state != "closed"),
        "current_step": current_step(ledger, feature),
        "steps": strip,
        "tasks": tasks,
        "tasks_done": tasks_done,
        "tasks_total": len(task_ids),
        "findings": findings,
        "review_pass": review_pass,
        "agent": agent,
        "blocked_by": blocked_by,
        "unblocks": unblocks,
        "gates": gates,
    }


def row_view(ledger: Ledger, bead: str, claims: dict[str, dict[str, Any]], now: dt.datetime) -> dict[str, Any]:
    row = ledger.rows[bead]
    until = parse_time(row.get("defer_until"))
    return {
        "bead": bead,
        "title": row.get("title", ""),
        "type": row.get("issue_type", ""),
        "kind": ledger.kind(bead),
        "status": ledger.status(bead),
        "until": until.date().isoformat() if until else None,
        "parent": ledger.parent.get(bead),
        "assignee": row.get("assignee") or None,
        "priority": row.get("priority"),
        "updated": ago(parse_time(row.get("updated_at")), now),
        "stale": bool(claims.get(bead, {}).get("stale")),
        "labels": ledger.labels(bead),
    }


def flat_list(ledger: Ledger, visible: list[str], opts: Options, claims: dict[str, dict[str, Any]], now: dt.datetime) -> list[dict[str, Any]]:
    rows = []
    for bead in visible:
        kind = ledger.kind(bead)
        issue_type = ledger.rows[bead].get("issue_type")
        # A step's issue_type is task, so `--type task` matches tasks by kind only.
        if opts.types and not any(t == kind or (kind not in ("step", "gate") and t == issue_type) for t in opts.types):
            continue
        if opts.labels and not set(opts.labels) <= set(ledger.labels(bead)):
            continue
        if not opts.types and not opts.labels and kind in ("step", "gate"):
            continue
        rows.append(row_view(ledger, bead, claims, now))
    return rows


# ---------------------------------------------------------------------- diagram


def diagrams_for(ledger: Ledger, visible: set[str], opts: Options, claims: dict[str, dict[str, Any]], waiting_gates: set[str]) -> tuple[list[dict[str, Any]], list[str]]:
    drawable = ("epic", "feature", "task", "step") if opts.steps else ("epic", "feature", "task")
    nodes = [b for b in tree_order(ledger, visible) if ledger.kind(b) in drawable]
    notes: list[str] = []
    if len(nodes) <= opts.max_nodes:
        return [mermaid(ledger, nodes, visible, claims, waiting_gates, opts)], notes
    trimmed = [b for b in nodes if ledger.kind(b) in ("epic", "feature")]
    left_out = len(nodes) - len(trimmed)
    notes.append(
        f"The map leaves out {left_out} tasks{' and steps' if opts.steps else ''}: {len(nodes)} nodes is over the {opts.max_nodes}-node cap. "
        "Feature cards list the tasks under each implement step; scope to a bead id, or pass --type task, for the rest."
    )
    if len(trimmed) <= opts.max_nodes:
        return [mermaid(ledger, trimmed, visible, claims, waiting_gates, opts)], notes
    by_epic: dict[str, list[str]] = {}
    for bead in trimmed:
        key = ledger.nearest(bead, ("epic",)) or ""
        by_epic.setdefault(key, []).append(bead)
    notes.append(f"Epics and features alone are {len(trimmed)} nodes, so the map is split into one diagram per epic.")
    diagrams = []
    for key in sorted(by_epic, key=natural_key):
        group = by_epic[key]
        shown = group[: opts.max_nodes]
        diagram = mermaid(ledger, shown, visible, claims, waiting_gates, opts)
        diagram["epic"] = key or None
        if len(group) > len(shown):
            diagram["truncated"] = len(group) - len(shown)
        diagrams.append(diagram)
    return diagrams, notes


def tree_order(ledger: Ledger, beads: set[str]) -> list[str]:
    """Beads depth-first from their topmost ancestor in the set, so a map lists parents first."""
    order: list[str] = []
    seen: set[str] = set()

    def visit(bead: str) -> None:
        # A hidden parent, such as a closed step, is walked through but not listed.
        if bead in seen:
            return
        seen.add(bead)
        if bead in beads:
            order.append(bead)
        for child in ledger.children.get(bead, []):
            visit(child)

    tops = [b for b in beads if not any(a in beads for a in ledger.ancestors(b))]
    for top in sorted(tops, key=lambda b: (ledger.kind(b) != "epic", natural_key(b))):
        visit(top)
    return order


def step_state(ledger: Ledger, step: str) -> str:
    """in_progress when the step or anything under it is in progress."""
    if not ledger.is_open(step):
        return "closed"
    if any(ledger.status(b) == "in_progress" for b in [step, *ledger.descendants(step)]):
        return "in_progress"
    return "open"


def node_state(ledger: Ledger, bead: str, claims: dict[str, dict[str, Any]], waiting_gates: set[str]) -> str:
    kind = ledger.kind(bead)
    if kind == "epic":
        return "epic"
    family = [bead, *ledger.descendants(bead)] if kind == "feature" else [bead]
    if not ledger.is_open(bead):
        return "closed"
    if any(b in claims and claims[b]["stale"] for b in family):
        return "stale"
    if any(b in waiting_gates for b in family):
        return "gate"
    if ledger.status(bead) == "deferred":
        return "deferred"
    externally = [dst for b in family if ledger.is_open(b) for dst in ledger.external_blockers(b) if dst not in family]
    if externally or ledger.status(bead) == "blocked":
        return "blocked"
    if any(ledger.status(b) == "in_progress" for b in family):
        return "wip"
    return "open"


def node_detail(ledger: Ledger, bead: str, waiting_gates: set[str]) -> str:
    kind = ledger.kind(bead)
    if kind == "epic":
        kids = [c for c in ledger.children.get(bead, []) if ledger.kind(c) == "feature"]
        if kids:
            return f"{sum(1 for c in kids if not ledger.is_open(c))}/{len(kids)} features"
        tasks = [c for c in ledger.descendants(bead) if ledger.kind(c) == "task"]
        return f"{sum(1 for c in tasks if not ledger.is_open(c))}/{len(tasks)} tasks"
    if kind == "feature":
        step = current_step(ledger, bead)
        if step is None:
            return ICON["closed"] if not ledger.is_open(bead) else ""
        step_bead = ledger.step_bead(bead, step)
        if step == "implement" and step_bead:
            tasks = [c for c in ledger.children.get(step_bead, []) if ledger.kind(c) == "task"]
            if tasks:
                return f"implement {ICON[step_state(ledger, step_bead)]} {sum(1 for t in tasks if not ledger.is_open(t))}/{len(tasks)} tasks"
        if step == "review" and step_bead:
            open_findings = [c for c in ledger.children.get(step_bead, []) if ledger.is_open(c)]
            if open_findings:
                return f"review {ICON['in_progress']} {len(open_findings)} findings"
        if step_bead and any(g in waiting_gates for g in ledger.open_blockers(step_bead)):
            return f"{step} {ICON['needs_you']} human gate"
        return f"{step} {ICON[step_state(ledger, step_bead)] if step_bead else ''}".strip()
    return ""


def mermaid(ledger: Ledger, nodes: list[str], visible: set[str], claims: dict[str, dict[str, Any]], waiting_gates: set[str], opts: Options) -> dict[str, Any]:
    ids = {bead: f"n{index}" for index, bead in enumerate(nodes)}
    shown = set(nodes)

    def rep(bead: str) -> str | None:
        for node in [bead, *ledger.ancestors(bead)]:
            if node in shown:
                return node
        return None

    lines = ["flowchart LR"]
    for bead in nodes:
        kind = ledger.kind(bead)
        head = f"{bead} · {kind}" if kind != "step" else f"{bead}"
        parts = [mermaid_text(head, 60), mermaid_text(ledger.rows[bead].get("title", ""))]
        detail = node_detail(ledger, bead, waiting_gates)
        if detail:
            parts.append(mermaid_text(detail, 60))
        lines.append(f'  {ids[bead]}["{"<br/>".join(parts)}"]:::{node_state(ledger, bead, claims, waiting_gates)}')
    edges: list[str] = []
    seen: set[tuple[str, str, str]] = set()
    for bead in nodes:
        parent = rep(ledger.parent[bead]) if bead in ledger.parent else None
        if parent is not None and (parent, bead, "p") not in seen:
            seen.add((parent, bead, "p"))
            edges.append(f"  {ids[parent]} --> {ids[bead]}")
    for src in sorted((b for b in visible if ledger.is_open(b)), key=natural_key):
        for dst in ledger.external_blockers(src):
            a, b = rep(dst), rep(src)
            if a is None or b is None or a == b or (a, b, "b") in seen:
                continue
            if a in ledger.ancestors(b) or b in ledger.ancestors(a):
                continue
            seen.add((a, b, "b"))
            edges.append(f"  {ids[a]} -. blocks .-> {ids[b]}")
    lines.extend(edges)
    lines.extend([
        "  classDef epic fill:#eef,stroke:#557",
        "  classDef wip fill:#fff4d6,stroke:#c90",
        "  classDef open fill:#fff,stroke:#999",
        "  classDef closed fill:#eaf5ea,stroke:#6a6",
        "  classDef blocked fill:#fde2e2,stroke:#c33",
        "  classDef stale fill:#fde2e2,stroke:#c33,stroke-dasharray:4 2",
        "  classDef gate fill:#e6defc,stroke:#74c",
        "  classDef deferred fill:#eef3f8,stroke:#89a",
    ])
    return {"nodes": len(nodes), "mermaid": "\n".join(lines)}


# --------------------------------------------------------------------- markdown


def bar(done: int, total: int, width: int = 16) -> str:
    filled = round(width * done / total) if total else 0
    return "█" * filled + "░" * (width - filled)


def bead_ref(bead: str, title: Any = None) -> str:
    return f"{md(bead, None)} {md(title, TABLE_TITLE_MAX)}" if title else md(bead, None)


def branch_cell(branch: str | None, pr: dict[str, Any] | None) -> str:
    parts = []
    if branch:
        parts.append(code(branch))
    if pr:
        label = f"{pr['sigil']}{pr['number']}" + (" (draft)" if pr.get("draft") else "")
        parts.append(f"[{label}]({pr['url']})" if pr.get("url") else label)
    return " · ".join(parts) or "—"


def fresh_cell(fresh: dict[str, Any]) -> str:
    if fresh["stale"]:
        return f"**{md(fresh['text'], None)} {ICON['stale']} stale**"
    return f"{md(fresh['text'], None)}" + (" ✓" if fresh["source"] == "lease" else "")


def render_header(result: dict[str, Any]) -> list[str]:
    counts = result["counts"]
    marks = [
        ("closed", counts["closed"], ""),
        ("in_progress", counts["in_progress"], ""),
        ("blocked", counts["blocked"], ""),
        ("needs_you", counts["needs_you"], ""),
        ("deferred", counts["deferred"], ""),
        ("stale", counts["stale"], " stale"),
    ]
    parts = [f"{counts['features']} features, {counts['tasks']} tasks"]
    parts += [f"{ICON[key]} {value}{suffix}" for key, value, suffix in marks if value]
    head = [md(result["repo"], None), result["generated_at"], f"scope {code(result['scope'])}", " · ".join(parts)]
    return [f"# Beads overview · {md(result['scope'], 80)}", " · ".join(p for p in head if p)]


def render_needs_you(items: list[dict[str, Any]]) -> list[str]:
    if not items:
        return []
    lines = ["", "## Needs you", "| Bead | Waiting on | Since |", "|---|---|---|"]
    for item in items:
        subject = bead_ref(item["feature"] or item["gate"], item["title"])
        lines.append(f"| {subject} | {md(item['waits_on'], 80)}: {code(item['resolve'])} | {item['since']} |")
    return lines


def render_agents(items: list[dict[str, Any]]) -> list[str]:
    if not items:
        return []
    lines = ["", "## Agents at work", "| Actor | Bead | Step | Last seen | Branch / PR |", "|---|---|---|---|---|"]
    for agent in items:
        lines.append(
            f"| {md(agent['actor'], 40)} | {bead_ref(agent['bead'], agent['title'])} | {md(agent['step'] or '—', None)} | "
            f"{fresh_cell(agent['freshness'])} | {branch_cell(agent['branch'], agent['pr'])} |"
        )
    return lines


def blocked_cells(item: dict[str, Any]) -> tuple[str, str]:
    why = item["why"]
    if why == "deferred":
        return f"{ICON['deferred']} deferred" + (f" until {item['until']}" if item.get("until") else ""), "—"
    if why == "stale claim":
        return f"{ICON['stale']} stale claim", f"{md(item['actor'], 40)}, last seen {md(item['freshness']['text'], None)}"
    text = why
    if item.get("waiting"):
        count = len(item["waiting"])
        text += f" ({count} waiting)"
    unknown = set(item.get("unknown", []))
    return text, ", ".join(md(b, None) + (" (not in this ledger)" if b in unknown else "") for b in item["by"]) or "—"


def render_blocked(items: list[dict[str, Any]]) -> list[str]:
    if not items:
        return []
    lines = ["", "## Blocked", "| Bead | Why | Blocked by |", "|---|---|---|"]
    for item in items:
        why, by = blocked_cells(item)
        lines.append(f"| {bead_ref(item['bead'], item['title'])} | {why} | {by} |")
    return lines


def render_diagrams(diagrams: list[dict[str, Any]]) -> list[str]:
    lines: list[str] = []
    for diagram in diagrams:
        heading = "## Map" + (f" · {md(diagram['epic'], None)}" if diagram.get("epic") else "")
        lines += ["", heading, "```mermaid", diagram["mermaid"], "```"]
        if diagram.get("truncated"):
            lines.append(f"_{diagram['truncated']} more features not drawn._")
    return lines


def render_features(groups: list[dict[str, Any]]) -> list[str]:
    lines: list[str] = []
    for group in groups:
        if not group["cards"] and not group["inactive"] and not group["done"]:
            continue
        heading = "## Features · " + (bead_ref(group["epic"], group["title"]) if group["epic"] else "no epic")
        if group["progress"]:
            done, total = group["progress"]
            heading += f" {code(bar(done, total))} {done}/{total}"
        lines += ["", heading]
        for card in group["cards"]:
            lines.extend(render_card(card))
        if group["inactive"]:
            shown = group["inactive"][:INACTIVE_SHOWN]
            more = len(group["inactive"]) - len(shown)
            line = f"{len(group['inactive'])} more not started: " + ", ".join(md(b, None) for b in shown)
            lines += ["", line + (f" and {more} more" if more else "")]
        if group["done"]:
            shown = group["done"][:INACTIVE_SHOWN]
            more = len(group["done"]) - len(shown)
            line = f"{ICON['closed']} {len(group['done'])} done: " + ", ".join(md(b, None) for b in shown)
            lines += ["", line + (f" and {more} more" if more else "")]
    return lines


def render_recent(items: list[dict[str, Any]]) -> list[str]:
    if not items:
        return []
    lines = ["", f"## Recently done ({RECENT_HOURS}h)"]
    for r in items:
        by = f" · {md(r['by'], 40)}" if r.get("by") else ""
        lines.append(f"- {ICON['closed']} {bead_ref(r['bead'], r['title'])} · {r['ago']}{by}")
    return lines


def render(result: dict[str, Any]) -> str:
    out = render_header(result)
    if "filtered" in result:
        out += ["", f"## Matching beads ({len(result['filtered'])})"]
        out += bead_table(result["filtered"]) if result["filtered"] else ["_None._"]
    else:
        out += render_needs_you(result["needs_you"])
        out += render_agents(result["agents"])
        out += render_blocked(result["blocked"])
        out += render_diagrams(result.get("diagrams", []))
        out += render_features(result["feature_groups"])
        if result["other"]:
            out += ["", "## Other open beads", *bead_table(result["other"])]
        out += render_recent(result["recently_done"])
    out += notes(result["notes"])
    return "\n".join(out) + "\n"


def notes(items: list[str]) -> list[str]:
    return ["", *[f"_{md(n, None)}_" for n in items]] if items else []


def bead_table(rows: list[dict[str, Any]]) -> list[str]:
    lines = ["| Bead | Type | Status | Parent | Assignee | P | Updated |", "|---|---|---|---|---|---|---|"]
    for r in rows:
        status = r["status"]
        icon = ICON.get(status, ICON["open"] if status == "open" else "")
        text = f"{icon} {status}".strip()
        if status == "deferred" and r.get("until"):
            text += f" to {r['until']}"
        if r.get("stale"):
            text += f" {ICON['stale']} stale"
        priority = f"P{r['priority']}" if isinstance(r.get("priority"), int) else "—"
        lines.append(
            f"| {bead_ref(r['bead'], r['title'])} | {md(r['type'], 20)} | {md(text, None)} | {md(r['parent'] or '—', None)} | "
            f"{md(r['assignee'] or '—', 40)} | {priority} | {r['updated']} |"
        )
    return lines


def render_card(card: dict[str, Any]) -> list[str]:
    icon = {"needs_you": ICON["needs_you"], "blocked": ICON["blocked"], "in_progress": ICON["in_progress"], "closed": ICON["closed"]}.get(card["state"], ICON["open"])
    title = f"### {icon} {md(card['id'], None)} · {md(card['title'], 80)}"
    if card["stale"]:
        title += f" {ICON['stale']}"
    if card["state"] == "needs_you":
        title += " — needs you"
    lines = ["", title]
    if card["steps"]:
        strip = " → ".join(f"{s['step']} {ICON[s['state']]}" for s in card["steps"])
        lines += ["", code(strip), ""]
    else:
        lines.append("")
    agent = card["agent"]
    if agent:
        fresh = agent["freshness"]
        seen = f"**last seen {fresh['text']}, stale**" if fresh["stale"] else f"last seen {fresh['text']}"
        bits = [md(agent["actor"], 40), md(seen, None) if not fresh["stale"] else seen]
        if agent["bead"] != card["id"]:
            bits.append(f"on {md(agent['bead'], None)}")
        if agent["branch"] or agent["pr"]:
            bits.append(branch_cell(agent["branch"], agent["pr"]))
        lines.append("- **Agent:** " + " · ".join(bits))
    if card["tasks_total"]:
        done = card["tasks_done"]
        open_tasks = [t for t in card["tasks"] if t["status"] != "closed"]
        shown = open_tasks[:TASKS_SHOWN]
        parts = [f"{ICON.get(t['status'], ICON['open'])} {bead_ref(short(t['bead'], card['id']), t['title'])}" for t in shown]
        if len(open_tasks) > len(shown):
            parts.append(f"and {len(open_tasks) - len(shown)} more")
        if done:
            parts.insert(0, f"{ICON['closed']} {done} done")
        lines.append(f"- **Tasks {done}/{card['tasks_total']}:** " + " · ".join(parts))
    if card["findings"]:
        label = f"Review pass {card['review_pass']}, " if card["review_pass"] is not None else ""
        names = " · ".join(bead_ref(short(f["bead"], card["id"]), f["title"]) for f in card["findings"][:TASKS_SHOWN])
        lines.append(f"- **{md(label, None)}{len(card['findings'])} open findings:** {names}")
    if card["blocked_by"]:
        lines.append("- **Blocked by:** " + ", ".join(md(b, None) for b in card["blocked_by"]))
    if card["gates"]:
        lines.append("- **Waiting on:** your sign-off · " + ", ".join(code(f"bd gate resolve {g}") for g in card["gates"]))
    if card["unblocks"]:
        lines.append("- **Unblocks:** " + ", ".join(md(b, None) for b in card["unblocks"]))
    return lines


def short(bead: str, feature: str) -> str:
    return bead[len(feature) + 1:] if bead.startswith(feature + ".") else bead


def render_no_epic(error: NoCurrentEpic, repo: str | None = None) -> str:
    lines = ["# Beads overview · no current epic", md(repo or "", None), "", md(str(error), None), ""]
    if error.epics:
        lines += ["Open epics (pass one as the scope, or `epics` for all):", ""]
        lines += [f"- {bead_ref(e['id'], e['title'])} ({e['status']})" for e in error.epics]
    else:
        lines.append("This ledger has no open epics. Use the scope `all` for every open bead.")
    return "\n".join(lines) + "\n"


# -------------------------------------------------------------------------- cli


def default_actor() -> str | None:
    for name in ("BEADS_ACTOR", "BD_ACTOR"):
        value = os.environ.get(name)
        if value:
            return value
    return None


_HOST_SEGMENT = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}")


def actor_host() -> str:
    """The machine an actor names: $BEADS_NODE_ID, else the short hostname, else `unknown` (as the plugin's actorHost)."""
    import socket

    def clean(value: str | None) -> str | None:
        if value is None:
            return None
        label = re.sub(r"[^A-Za-z0-9._-]", "_", value.strip())[:64]
        return label if _HOST_SEGMENT.fullmatch(label) else None

    try:
        short = clean(socket.gethostname().split(".")[0])
    except OSError:
        short = None
    return clean(os.environ.get("BEADS_NODE_ID")) or short or "unknown"


def legacy_actor(actor: str, host: str) -> str | None:
    """`actor` without its host segment, only when that segment is this machine's: the pre-upgrade actor of the same session."""
    parts = actor.split("/")
    if len(parts) < 3 or parts[1] != host:
        return None
    return "/".join([parts[0], *parts[2:]])


def _prune(value: Any) -> Any:
    """Drop None, False, empty lists and empty dicts, recursively; keep 0 and other falsy numbers."""
    if isinstance(value, dict):
        pruned = {key: _prune(item) for key, item in value.items()}
        return {key: item for key, item in pruned.items() if item is not None and item is not False and item != [] and item != {}}
    if isinstance(value, list):
        return [_prune(item) for item in value]
    return value


def compact(value: Any) -> Any:
    """`value` without None, False, empty lists and empty dicts, at any depth."""
    return _prune(value)


def _compact_agent(agent: dict[str, Any]) -> dict[str, Any]:
    freshness = agent.get("freshness") or {}
    return {
        "actor": agent.get("actor"),
        "bead": agent.get("bead"),
        "title": agent.get("title"),
        "step": agent.get("step"),
        "age": freshness.get("age"),
        "stale": freshness.get("stale"),
        "branch": agent.get("branch"),
        "pr": agent.get("pr"),
    }


def _compact_row(row: dict[str, Any]) -> dict[str, Any]:
    kept = {key: row.get(key) for key in ("bead", "title", "type", "status", "until", "parent", "assignee", "priority", "updated", "stale", "labels")}
    return kept


def _compact_card(card: dict[str, Any]) -> dict[str, Any]:
    steps = card.get("steps") or []
    closed = sum(1 for step in steps if step.get("state") == "closed")
    current = card.get("current_step")
    agent = card.get("agent")
    return {
        "id": card.get("id"),
        "title": card.get("title"),
        "state": card.get("state"),
        "stale": card.get("stale"),
        "step": f"{current} {closed}/{len(steps)}" if current and steps else current,
        "tasks": card.get("tasks"),
        "tasks_done": card.get("tasks_done") if card.get("tasks_total") else None,
        "tasks_total": card.get("tasks_total") or None,
        "findings": card.get("findings"),
        "review_pass": card.get("review_pass"),
        "agent": _compact_agent(agent) if isinstance(agent, dict) else None,
        "blocked_by": card.get("blocked_by"),
        "unblocks": card.get("unblocks"),
        "gates": card.get("gates"),
    }


def _compact_blocked(item: dict[str, Any]) -> dict[str, Any]:
    freshness = item.get("freshness") or {}
    kept = {key: value for key, value in item.items() if key != "freshness"}
    if freshness:
        kept["age"] = freshness.get("age")
        kept["stale"] = freshness.get("stale")
    return kept


COMPACT_LIMIT = 10
_LIMITED = ("needs_you", "agents", "blocked", "other", "recently_done")


def _apply_limit(out: dict[str, Any], limit: int) -> dict[str, int]:
    """Cut each list and each group's cards to `limit` entries, in place; return what was left out."""
    more: dict[str, int] = {}
    for section in _LIMITED:
        items = out.get(section)
        if isinstance(items, list) and len(items) > limit:
            more[section] = len(items) - limit
            out[section] = items[:limit]
    for group in out.get("feature_groups") or []:
        cards = group.get("cards") or []
        if len(cards) > limit:
            more[f"cards:{group.get('epic') or '-'}"] = len(cards) - limit
            group["cards"] = cards[:limit]
    return more


_SHAPERS = {
    "agents": _compact_agent,
    "blocked": _compact_blocked,
    "other": _compact_row,
}


def compact_overview(result: dict[str, Any], limit: int = 0) -> dict[str, Any]:
    """The overview for an agent to read: no Mermaid map, no prose freshness text, no empty fields.

    A positive `limit` keeps the first `limit` entries of each list and of each feature group's cards;
    `more` counts what it left out, per section, so the reader knows to narrow the scope.
    """
    out = {key: value for key, value in result.items() if key != "diagrams"}
    for section, shape in _SHAPERS.items():
        if section in result:
            out[section] = [shape(item) for item in result.get(section) or []]
    if "feature_groups" in result:
        out["feature_groups"] = [
            {**group, "cards": [_compact_card(card) for card in group.get("cards") or []]} for group in result.get("feature_groups") or []
        ]
    more = _apply_limit(out, limit) if limit > 0 else {}
    if more:
        out["more"] = more
    return compact(out)


def parse_args(argv: list[str] | None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Read-only overview of a Beads ledger.")
    parser.add_argument("scope", nargs="?", default="current", help="current (default), epics, all, or a bead id")
    parser.add_argument("--type", dest="types", action="append", default=[], help="Only beads of this type, as a flat list (repeatable)")
    parser.add_argument("--label", dest="labels", action="append", default=[], help="Only beads with this label, as a flat list (repeatable; all must match)")
    parser.add_argument("--steps", action="store_true", help="Draw molecule steps as map nodes")
    parser.add_argument("--closed", action="store_true", help="Keep closed beads in the tables and the map")
    parser.add_argument("--stale", type=float, default=DEFAULT_STALE_HOURS, help="Hours without an update before a claim with no local lease counts as stale (default 2)")
    parser.add_argument("--max-nodes", type=int, default=DEFAULT_MAX_NODES, help="Largest map before tasks are left out (default 60)")
    parser.add_argument("--no-prs", action="store_true", help="Skip the gh/glab PR lookup")
    parser.add_argument("--actor", default=None, help="Actor whose claims pick the current epic (default $BEADS_ACTOR, then $BD_ACTOR)")
    parser.add_argument("--json", action="store_true", help="Print the overview as JSON")
    parser.add_argument("--compact", action="store_true", help="Print compact one-line JSON for an agent: no map, no empty fields")
    parser.add_argument("--limit", type=int, default=COMPACT_LIMIT, help="With --compact, entries kept per list (default 10; 0 keeps all)")
    parser.add_argument("--map", action="store_true", help="Print the Markdown overview with its Mermaid map, overriding --compact and --json")
    args = parser.parse_args(argv)
    if args.stale <= 0:
        parser.error("--stale must be positive")
    if args.max_nodes < 1:
        parser.error("--max-nodes must be at least 1")
    if args.limit < 0:
        parser.error("--limit must be 0 or more")
    if args.map:
        args.compact = args.json = False
    return args


def main(argv: list[str] | None = None, now: dt.datetime | None = None) -> int:
    args = parse_args(argv)
    opts = Options(
        scope=args.scope,
        types=args.types,
        labels=args.labels,
        steps=args.steps,
        closed=args.closed,
        stale_hours=args.stale,
        max_nodes=args.max_nodes,
        actor=args.actor or default_actor(),
        # Only the session's own actor from the environment has a pre-upgrade form; an explicit --actor stays exact.
        legacy_actor=None if args.actor or default_actor() is None else legacy_actor(default_actor() or "", actor_host()),
    )
    now = now or dt.datetime.now(dt.UTC)
    signal.signal(signal.SIGTERM, terminate)
    try:
        ledger = Ledger(load_export())
    except RuntimeError as error:
        print(f"beads overview: {error}", file=sys.stderr)
        return 2
    try:
        return report(ledger, opts, args, now)
    except MalformedHierarchy as error:
        print(f"beads overview: {error}", file=sys.stderr)
        return 2


def report(ledger: Ledger, opts: Options, args: argparse.Namespace, now: dt.datetime) -> int:
    git = read_git()
    try:
        _label, roots = resolve_scope(ledger, opts, git.branch)
    except NoCurrentEpic as error:
        if args.compact:
            print(json.dumps(compact({"error": str(error), "repo": git.repo, "open_epics": error.epics}), separators=(",", ":"), default=str))
        elif args.json:
            print(json.dumps({"error": str(error), "repo": git.repo, "open_epics": error.epics}, indent=2))
        else:
            sys.stdout.write(render_no_epic(error, git.repo))
        return 3
    except ValueError as error:
        print(f"beads overview: {error}", file=sys.stderr)
        return 2
    scoped = in_scope(ledger, roots)
    wanted = {
        git.agent_branches[node]
        for bead in scoped
        if ledger.rows[bead].get("status") == "in_progress"
        for node in [bead, *ledger.ancestors(bead)]
        if node in git.agent_branches
    }
    prs = lookup_prs(git.remote_url, wanted, not args.no_prs)
    result = build(ledger, opts, git, prs, now)
    if args.compact:
        print(json.dumps(compact_overview(result, args.limit), separators=(",", ":"), default=str))
    elif args.json:
        print(json.dumps(result, indent=2, default=str))
    else:
        sys.stdout.write(render(result))
    return 0


if __name__ == "__main__":
    sys.exit(main())
