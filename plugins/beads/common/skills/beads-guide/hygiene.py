#!/usr/bin/env python3
"""Read-only pre-pass, merge and render steps of the ledger hygiene audit (beads-guide references/hygiene.md).

scan    selects the slice through `bd list` filters, loads 1-hop context from
        `bd export`, runs every mechanical check and writes candidates.json,
        slice.jsonl and a spawn plan.
merge   folds the ledger-auditor findings into proposed.json and report.md.
render  turns the approved part of proposed.json into proposed.batch (one
        `bd batch` transaction) and commands.json (argv lists for the writes
        `bd batch` cannot carry).

The script never writes to the ledger: every bd call carries --readonly. The
coordinator runs the writes itself, so the harness write gate serialises them.
"""

from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
import os
import re
import subprocess
import sys
import uuid
from pathlib import Path
from typing import Any

LENSES = ("status", "stale", "closure", "hierarchy", "deps", "metadata", "duplicates", "spec")
# Tier per lens and the agent that runs it on OpenCode and Claude Code. On Pi the
# coordinator spawns `ledger-auditor` and sets the tier's model explicitly.
LENS_TIER = {
    "status": "cheap",
    "stale": "cheap",
    "metadata": "cheap",
    "duplicates": "cheap",
    "closure": "standard",
    "hierarchy": "standard",
    "deps": "standard",
    "spec": "strong",
}
TIER_AGENT = {"cheap": "ledger-auditor-fast", "standard": "ledger-auditor", "strong": "ledger-auditor-high"}
SHARD_LIMIT = 40
DEFAULT_THRESHOLDS = {"in_progress_days": 3, "blocked_days": 14, "open_days": 30}
ACTIVE_STATUSES = ("open", "in_progress", "blocked")
WORK_TYPES = ("task", "bug", "chore", "feature")
CONTAINER_TYPES = ("epic", "feature")
TYPE_RANK = {"epic": 3, "feature": 2}
FLAT_EPIC_TASK_LIMIT = 6
BATCH_UPDATE_KEYS = ("status", "priority", "title", "assignee")
STATUSES = ("open", "in_progress", "blocked", "deferred", "closed")
DEP_TYPES = ("blocks", "related", "tracks", "discovered-from")
ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")
LABEL_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9:_./-]*$")
META_KEY_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_.-]*$")
CONTROL_RE = re.compile(r"[\x00-\x1f\x7f]")
# Fields whose change after the scan means an approved fix may be stale (APPLY re-checks them).
FINGERPRINT_KEYS = ("status", "assignee", "updated_at", "lease_expires_at", "heartbeat_at", "closed_at", "metadata", "dependencies")
# The op kinds each check may carry; a check not listed carries none. Targets are checked in op_problem.
OP_POLICY: dict[str, tuple[str, ...]] = {
    "stale:lease-expired": ("update",),
    "stale:idle-in-progress": ("update",),
    "stale:idle-open": ("close",),
    "closure:children-all-closed": ("close",),
    "closure:merged-but-open": ("close",),
    "closure:pr-recorded": ("close",),
    "closure:referenced-in-commit": ("close",),
    "hierarchy:no-parent": ("set-parent",),
    "hierarchy:placement": ("set-parent",),
    "deps:dangling-edge": ("dep-remove",),
    "deps:blocks-own-ancestor": ("dep-remove",),
    "deps:blocks-semantics": ("dep-remove", "dep-replace"),
    "deps:blocked-without-blocker": ("update",),
    "metadata:no-agent-routing": ("set-metadata",),
    "duplicates:exact": ("close",),
    "duplicates:similar": ("close",),
}
DEFAULT_TIMEOUT = 90.0
SPEC_PATH = re.compile(r"(?:specs/[\w./-]+|docs/(?:design|decisions)/[\w./-]+\.md)")


# --------------------------------------------------------------------------- io


def run_bd(args: list[str], timeout: float = DEFAULT_TIMEOUT) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["bd", "--readonly", *args],
        capture_output=True,
        text=True,
        errors="replace",
        timeout=timeout,
        check=False,
    )


def bd_json(args: list[str], timeout: float = DEFAULT_TIMEOUT) -> Any:
    result = run_bd([*args, "--json"], timeout)
    if result.returncode != 0:
        raise RuntimeError(f"bd {' '.join(args)} failed: {(result.stderr or result.stdout).strip()[:300]}")
    text = result.stdout.strip()
    try:
        return json.loads(text) if text else None
    except json.JSONDecodeError as error:
        raise RuntimeError(f"bd {' '.join(args)}: output is not JSON ({error})") from error


def load_export(timeout: float = DEFAULT_TIMEOUT) -> list[dict[str, Any]]:
    result = run_bd(["export"], timeout)
    if result.returncode != 0:
        raise RuntimeError(f"bd export failed: {(result.stderr or result.stdout).strip()[:300]}")
    rows = []
    for line in result.stdout.splitlines():
        line = line.strip()
        if line:
            try:
                row = json.loads(line)
            except json.JSONDecodeError as error:
                raise RuntimeError(f"bd export: a line is not JSON ({error})") from error
            if row.get("_type", "issue") == "issue":
                rows.append(row)
    return rows


# --------------------------------------------------------------------- helpers


def parse_time(value: Any) -> dt.datetime | None:
    if not isinstance(value, str) or not value:
        return None
    try:
        parsed = dt.datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=dt.UTC)


def age_days(row: dict[str, Any], now: dt.datetime) -> float | None:
    stamp = parse_time(row.get("updated_at"))
    return None if stamp is None else (now - stamp).total_seconds() / 86400


def metadata_of(row: dict[str, Any]) -> dict[str, Any]:
    value = row.get("metadata")
    if isinstance(value, str):
        try:
            value = json.loads(value)
        except json.JSONDecodeError:
            return {}
    return value if isinstance(value, dict) else {}


def split_list(value: str | None) -> list[str]:
    return [part.strip() for part in (value or "").split(",") if part.strip()]


class Graph:
    """Parent and dependency edges of the whole ledger, from `bd export`."""

    def __init__(self, rows: list[dict[str, Any]]):
        self.rows = {row["id"]: row for row in rows}
        self.parent: dict[str, str] = {}
        self.children: dict[str, list[str]] = {}
        self.edges: list[dict[str, str]] = []  # non parent-child: issue depends on depends_on
        for row in rows:
            for dep in row.get("dependencies") or []:
                src, dst, kind = dep.get("issue_id", row["id"]), dep.get("depends_on_id"), dep.get("type", "blocks")
                if not dst:
                    continue
                if kind == "parent-child":
                    self.parent[src] = dst
                    self.children.setdefault(dst, []).append(src)
                else:
                    self.edges.append({"from": src, "to": dst, "type": kind})

    def descendants(self, root: str, depth: int | None) -> list[str]:
        found, frontier, level = [], [root], 0
        while frontier and (depth is None or level < depth):
            level += 1
            frontier = [child for node in frontier for child in self.children.get(node, [])]
            found.extend(frontier)
        return found

    def ancestors(self, node: str) -> list[str]:
        chain, seen = [], {node}
        while node in self.parent and self.parent[node] not in seen:
            node = self.parent[node]
            seen.add(node)
            chain.append(node)
        return chain

    def root(self, node: str) -> str:
        chain = self.ancestors(node)
        return chain[-1] if chain else node

    def neighbours(self, node: str) -> set[str]:
        near = set(self.children.get(node, []))
        if node in self.parent:
            near.add(self.parent[node])
        for edge in self.edges:
            if edge["from"] == node:
                near.add(edge["to"])
            elif edge["to"] == node:
                near.add(edge["from"])
        return near


# --------------------------------------------------------------------- slicing


def list_args(filters: dict[str, Any]) -> list[list[str]]:
    """The `bd list` invocations that select the slice, one per type."""
    base = ["list", "--flat", "--limit", "0"]
    if filters.get("label"):
        base += ["--label-any", filters["label"]]
    if filters.get("label_all"):
        base += ["--label", filters["label_all"]]
    if filters.get("no_label"):
        base += ["--exclude-label", filters["no_label"]]
    if filters.get("id"):
        base += ["--id", filters["id"]]
    if filters.get("assignee"):
        base += ["--assignee", filters["assignee"]]
    if filters.get("priority"):
        low, _, high = str(filters["priority"]).partition("-")
        base += ["--priority-min", low, "--priority-max", high or low]
    if filters.get("since"):
        base += ["--updated-after", filters["since"]]
    if filters.get("text"):
        base += ["--title-contains", filters["text"]]
    if filters.get("closed_within") is not None:
        base += ["--status", "closed", "--closed-after", filters["closed_after"]]
    elif filters.get("status"):
        base += ["--status", filters["status"]]
    elif not filters.get("id"):
        base += ["--status", ",".join(ACTIVE_STATUSES)]
    types = split_list(filters.get("type"))
    calls = [base + ["--type", kind] for kind in types] if types else [base]
    # --mine also lists the session's pre-upgrade actor; select_slice merges the results by id.
    legacy = filters.get("legacy_assignee")
    if legacy and filters.get("assignee"):
        calls += [[legacy if word == filters["assignee"] and call[i - 1] == "--assignee" else word for i, word in enumerate(call)] for call in list(calls)]
    return calls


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


def resolve_filters(args: argparse.Namespace, now: dt.datetime) -> dict[str, Any]:
    filters = {
        key: getattr(args, key)
        for key in ("label", "label_all", "no_label", "under", "depth", "id", "type", "status", "priority", "assignee", "since", "closed_within", "text")
        if getattr(args, key) not in (None, "")
    }
    if args.mine:
        actor = os.environ.get("BD_ACTOR") or os.environ.get("BEADS_ACTOR")
        if not actor:
            raise RuntimeError("--mine needs BD_ACTOR or BEADS_ACTOR")
        filters["assignee"] = actor
        legacy = legacy_actor(actor, actor_host())
        if legacy:
            filters["legacy_assignee"] = legacy
    if filters.get("depth") is not None and int(filters["depth"]) < 1:
        raise RuntimeError("--depth must be 1 or more")
    if filters.get("depth") is not None and not filters.get("under"):
        raise RuntimeError("--depth needs --under")
    if filters.get("since") and not re.match(r"^\d{4}-\d{2}-\d{2}", filters["since"]):
        filters["since"] = commit_time(filters["since"])
    if filters.get("closed_within") is not None:
        filters["closed_after"] = (now - dt.timedelta(days=int(filters["closed_within"]))).date().isoformat()
    return filters


def commit_time(ref: str) -> str:
    """Commit time of REF; REF is resolved as a revision only, never parsed as an option."""
    if ref.startswith("-"):
        raise RuntimeError(f"--since {ref}: not a date and not a commit")
    resolved = subprocess.run(["git", "rev-parse", "--verify", "--quiet", "--end-of-options", f"{ref}^{{commit}}"], capture_output=True, text=True, check=False)
    sha = resolved.stdout.strip()
    if resolved.returncode != 0 or not re.fullmatch(r"[0-9a-f]{40,64}", sha):
        raise RuntimeError(f"--since {ref}: not a date and not a commit")
    shown = subprocess.run(["git", "show", "-s", "--format=%cI", sha], capture_output=True, text=True, check=False)
    if shown.returncode != 0 or not shown.stdout.strip():
        raise RuntimeError(f"--since {ref}: cannot read the commit time")
    return shown.stdout.strip()


def select_slice(filters: dict[str, Any], graph: Graph, timeout: float) -> list[str]:
    ids: list[str] = []
    for call in list_args(filters):
        for row in bd_json(call, timeout) or []:
            if row.get("id") not in ids:
                ids.append(row["id"])
    return narrow_under(ids, filters, graph)


def narrow_under(ids: list[str], filters: dict[str, Any], graph: Graph) -> list[str]:
    """Keep ROOT and its descendants down to --depth; the other filters still apply to every one."""
    root = filters.get("under")
    if not root:
        return ids
    depth = int(filters["depth"]) if filters.get("depth") else None
    allowed = set(graph.descendants(root, depth)) | {root}
    return [i for i in ids if i in allowed]


# ---------------------------------------------------------------------- checks


def candidate(lens: str, check: str, bead: str, evidence: dict[str, Any], *, decided: bool, op: dict[str, Any] | None = None, key: str | None = None) -> dict[str, Any]:
    return {
        "fid": f"{lens}:{check}:{key or bead}",
        "lens": lens,
        "check": check,
        "id": bead,
        "decided": decided,
        "evidence": evidence,
        "proposed_op": op,
    }


def brief_row(row: dict[str, Any]) -> dict[str, Any]:
    return {k: row.get(k) for k in ("id", "title", "status", "issue_type", "assignee", "updated_at") if row.get(k) is not None}


def check_status(slice_ids: list[str], graph: Graph, now: dt.datetime, git_refs: dict[str, bool]) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    rows = [graph.rows[i] for i in slice_ids]
    by_status: dict[str, int] = {}
    by_type: dict[str, int] = {}
    for row in rows:
        by_status[row["status"]] = by_status.get(row["status"], 0) + 1
        by_type[row["issue_type"]] = by_type.get(row["issue_type"], 0) + 1
    ready = [r["id"] for r in rows if r["status"] == "open" and not open_blockers(r["id"], graph)]
    in_progress = [{**brief_row(r), "age_days": round(age_days(r, now) or 0, 1)} for r in rows if r["status"] == "in_progress"]
    summary = {"count": len(rows), "by_status": by_status, "by_type": by_type, "ready": ready, "in_progress": in_progress}
    found = []
    for row in rows:
        if row["status"] not in ACTIVE_STATUSES:
            continue
        meta = metadata_of(row)
        for key in ("branch", "worktree"):
            value = meta.get(key)
            if isinstance(value, str) and value and git_refs.get(f"{key}:{value}") is False:
                found.append(candidate("status", f"{key}-gone", row["id"], {key: value, "status": row["status"]}, decided=False))
    return summary, found


def open_blockers(bead: str, graph: Graph) -> list[str]:
    return [
        e["to"]
        for e in graph.edges
        if e["from"] == bead and e["type"] == "blocks" and graph.rows.get(e["to"], {}).get("status") not in (None, "closed")
    ]


def check_stale(slice_ids: list[str], graph: Graph, now: dt.datetime, thresholds: dict[str, int]) -> list[dict[str, Any]]:
    found = []
    for bead in slice_ids:
        row = graph.rows[bead]
        status, age = row["status"], age_days(row, now)
        lease = parse_time(row.get("lease_expires_at"))
        if status == "in_progress" and lease and lease < now:
            found.append(candidate("stale", "lease-expired", bead, {"lease_expires_at": row["lease_expires_at"], "assignee": row.get("assignee")}, decided=True, op={"op": "update", "id": bead, "fields": {"status": "open", "assignee": ""}}))
            continue
        limit = thresholds.get(f"{status}_days")
        if age is None or limit is None or age < limit:
            continue
        evidence = {"status": status, "age_days": round(age, 1), "threshold_days": limit, "assignee": row.get("assignee")}
        if status == "in_progress":
            found.append(candidate("stale", "idle-in-progress", bead, evidence, decided=False, op={"op": "update", "id": bead, "fields": {"status": "open", "assignee": ""}}))
        elif status == "blocked":
            evidence["open_blockers"] = open_blockers(bead, graph)
            found.append(candidate("stale", "idle-blocked", bead, evidence, decided=False))
        elif row["issue_type"] not in CONTAINER_TYPES:
            found.append(candidate("stale", "idle-open", bead, evidence, decided=False))
    return found


def check_closure(slice_ids: list[str], graph: Graph, orphans: list[str]) -> list[dict[str, Any]]:
    found = []
    for bead in slice_ids:
        row = graph.rows[bead]
        kids = [graph.rows[c] for c in graph.children.get(bead, []) if c in graph.rows]
        meta = metadata_of(row)
        if row["status"] != "closed":
            if kids and all(k["status"] == "closed" for k in kids):
                found.append(candidate("closure", "children-all-closed", bead, {"children": [k["id"] for k in kids], "acceptance": row.get("acceptance_criteria")}, decided=False, op={"op": "close", "id": bead, "reason": "all children closed; acceptance met"}))
            if meta.get("merge_sha"):
                found.append(candidate("closure", "merged-but-open", bead, {"pr": meta.get("pr"), "merge_sha": meta["merge_sha"]}, decided=False, op={"op": "close", "id": bead, "reason": f"merged in {meta['merge_sha'][:12]}"}))
            elif meta.get("pr"):
                found.append(candidate("closure", "pr-recorded", bead, {"pr": meta["pr"]}, decided=False))
            if bead in orphans:
                found.append(candidate("closure", "referenced-in-commit", bead, {"source": "bd orphans"}, decided=False))
            parent = graph.parent.get(bead)
            if parent and graph.rows.get(parent, {}).get("status") == "closed":
                found.append(candidate("closure", "open-under-closed-parent", bead, {"parent": parent}, decided=True))
        else:
            blockers = open_blockers(bead, graph)
            if blockers:
                found.append(candidate("closure", "closed-while-blocked", bead, {"open_blockers": blockers}, decided=True))
            if not (row.get("close_reason") or "").strip():
                found.append(candidate("closure", "closed-without-reason", bead, {}, decided=True))
    return found


def check_hierarchy(slice_ids: list[str], graph: Graph) -> list[dict[str, Any]]:
    found = []
    containers = [brief_row(r) for r in graph.rows.values() if r["issue_type"] in CONTAINER_TYPES and r["status"] != "closed"]
    for bead in slice_ids:
        row = graph.rows[bead]
        kind, parent = row["issue_type"], graph.parent.get(bead)
        if parent and parent not in graph.rows:
            found.append(candidate("hierarchy", "missing-parent", bead, {"parent": parent}, decided=True))
            continue
        if parent and TYPE_RANK.get(kind, 1) >= TYPE_RANK.get(graph.rows[parent]["issue_type"], 1) and kind in CONTAINER_TYPES:
            found.append(candidate("hierarchy", "inverted-parent", bead, {"type": kind, "parent": parent, "parent_type": graph.rows[parent]["issue_type"]}, decided=True))
        if not parent and kind in WORK_TYPES and kind != "feature" and row["status"] != "closed":
            found.append(candidate("hierarchy", "no-parent", bead, {"title": row["title"], "open_containers": containers[:30]}, decided=False))
        if kind == "epic":
            kids = [graph.rows[c] for c in graph.children.get(bead, []) if c in graph.rows]
            tasks = [k for k in kids if k["issue_type"] != "feature"]
            if len(tasks) >= FLAT_EPIC_TASK_LIMIT and not any(k["issue_type"] == "feature" for k in kids):
                found.append(candidate("hierarchy", "flat-epic", bead, {"task_children": len(tasks)}, decided=False))
        if parent and kind in WORK_TYPES and kind != "feature" and row["status"] != "closed":
            better = better_container(row, parent, graph)
            if misplaced(parent, graph) or better:
                found.append(candidate("hierarchy", "placement", bead, {"title": row["title"], "parent": brief_row(graph.rows[parent]), "structural": misplaced(parent, graph), "better_match": better}, decided=False))
    return found


STOPWORDS = frozenset(
    ('a', 'an', 'and', 'the', 'of', 'to', 'for', 'in', 'on', 'with', 'by', 'from', 'is', 'be', 'add', 'fix', 'use', 'run', 'make', 'update', 'implement', 'write')
)


def words(text: Any) -> set[str]:
    return {w for w in re.findall(r"[a-z0-9]+", str(text or "").lower()) if len(w) > 2 and w not in STOPWORDS}


def container_words(node: str, graph: Graph) -> set[str]:
    row = graph.rows[node]
    return words(row.get("title")) | words(row.get("acceptance_criteria"))


def better_container(row: dict[str, Any], parent: str, graph: Graph) -> list[dict[str, Any]]:
    """Open containers whose title and acceptance share clearly more words with the bead than its parent chain does."""
    mine = words(row.get("title"))
    if not mine:
        return []
    home = max((len(mine & container_words(a, graph)) for a in [parent, *graph.ancestors(parent)]), default=0)
    scored = []
    for other in graph.rows.values():
        if other["issue_type"] not in CONTAINER_TYPES or other["status"] == "closed" or other["id"] == parent or other["id"] in graph.ancestors(parent):
            continue
        score = len(mine & container_words(other["id"], graph))
        if score >= 2 and score > home:
            scored.append((score, brief_row(other)))
    return [r for _, r in sorted(scored, key=lambda x: -x[0])[:3]]


def misplaced(parent: str, graph: Graph) -> bool:
    """A work bead belongs under a feature when its epic has features, and never under a work bead."""
    kind = graph.rows[parent]["issue_type"]
    if kind not in CONTAINER_TYPES:
        return True
    return kind == "epic" and any(graph.rows.get(c, {}).get("issue_type") == "feature" for c in graph.children.get(parent, []))


def check_deps(slice_ids: list[str], graph: Graph, cycles: list[list[str]]) -> list[dict[str, Any]]:
    found, members = [], set(slice_ids)
    for cycle in cycles:
        if members & set(cycle):
            found.append(candidate("deps", "cycle", cycle[0], {"cycle": cycle}, decided=True, key="->".join(cycle)))
    for edge in graph.edges:
        src, dst = edge["from"], edge["to"]
        if src not in members and dst not in members:
            continue
        bead = src if src in members else dst
        key = f"{src}->{dst}"
        # The edge belongs to its `from` bead; a fix is proposed only when that bead is in the slice.
        remove = {"op": "dep-remove", "from": src, "to": dst} if src in members else None
        if dst not in graph.rows or src not in graph.rows:
            found.append(candidate("deps", "dangling-edge", bead, edge, decided=True, op=remove, key=key))
            continue
        if edge["type"] != "blocks":
            continue
        if dst in graph.ancestors(src) or src in graph.ancestors(dst):
            found.append(candidate("deps", "blocks-own-ancestor", bead, edge, decided=True, op=remove, key=key))
            continue
        if graph.rows[src]["status"] != "closed":
            found.append(candidate("deps", "blocks-semantics", bead, {**edge, "from_title": graph.rows[src]["title"], "to_title": graph.rows[dst]["title"], "to_status": graph.rows[dst]["status"]}, decided=False, key=key))
    for bead in slice_ids:
        row = graph.rows[bead]
        if row["status"] == "blocked" and not open_blockers(bead, graph):
            found.append(candidate("deps", "blocked-without-blocker", bead, {}, decided=True, op={"op": "update", "id": bead, "fields": {"status": "open"}}))
    return found


def check_metadata(slice_ids: list[str], graph: Graph, lint: dict[str, list[str]]) -> list[dict[str, Any]]:
    found = []
    for bead in slice_ids:
        row = graph.rows[bead]
        meta, kind, status = metadata_of(row), row["issue_type"], row["status"]
        if status != "closed" and kind in WORK_TYPES and kind != "feature" and not meta.get("execution_agent_type"):
            found.append(candidate("metadata", "no-agent-routing", bead, {"title": row["title"], "type": kind}, decided=False, op={"op": "set-metadata", "id": bead, "key": "execution_agent_type", "value": None}))
        if status != "closed" and kind in WORK_TYPES and not (row.get("acceptance_criteria") or "").strip():
            found.append(candidate("metadata", "no-acceptance", bead, {"type": kind}, decided=True))
        if status == "in_progress" and not (meta.get("branch") or meta.get("worktree")):
            found.append(candidate("metadata", "no-git-anchor", bead, {"assignee": row.get("assignee")}, decided=True))
        if status == "closed" and meta.get("pr") and not meta.get("merge_sha"):
            found.append(candidate("metadata", "pr-without-merge-sha", bead, {"pr": meta["pr"]}, decided=True))
        if lint.get(bead):
            found.append(candidate("metadata", "lint-missing-sections", bead, {"missing": lint[bead]}, decided=True))
    return found


def check_duplicates(slice_ids: list[str], exact: list[dict[str, Any]], similar: list[dict[str, Any]]) -> list[dict[str, Any]]:
    found, members = [], set(slice_ids)
    for group in exact:
        target, others = group.get("target"), [i for i in group.get("ids", []) if i != group.get("target")]
        for bead in others:
            if bead in members or target in members:
                op = {"op": "close", "id": bead, "reason": f"duplicate of {target}"} if bead in members else None
                found.append(candidate("duplicates", "exact", bead, {"target": target}, decided=True, op=op))
    for pair in similar:
        a, b = pair.get("a"), pair.get("b")
        if not (isinstance(a, str) and isinstance(b, str)):
            continue
        if a in members or b in members:
            found.append(candidate("duplicates", "similar", a if a in members else b, {"pair": [a, b], "similarity": pair.get("similarity")}, decided=False, key="<>".join(sorted((a, b)))))
    return found


def check_spec(slice_ids: list[str], graph: Graph, repo: Path, extra: list[str]) -> list[dict[str, Any]]:
    roots: list[str] = []
    members = set(slice_ids)
    for bead in slice_ids:
        chain = [bead, *graph.ancestors(bead)]
        containers = [n for n in chain if graph.rows.get(n, {}).get("issue_type") in CONTAINER_TYPES]
        if not containers:
            continue
        top = containers[-1]
        if top not in roots and (graph.rows[top]["status"] != "closed" or top in members):
            roots.append(top)
    found = []
    for node in roots:
        row = graph.rows[node]
        text = " ".join(str(row.get(k) or "") for k in ("description", "design", "acceptance_criteria", "spec_id"))
        sources = sorted({m.rstrip(".,)") for m in SPEC_PATH.findall(text)} | set(extra))
        present = [s for s in sources if (repo / s).exists()]
        found.append(candidate("spec", "conformance", node, {"sources": present, "missing_sources": sorted(set(sources) - set(present)), "children": graph.descendants(node, None)}, decided=False))
    return found


# ------------------------------------------------------------ bd tool wrappers


def tool_outputs(lenses: list[str], timeout: float) -> tuple[dict[str, Any], list[str]]:
    """Output of the bd hygiene commands the selected lenses need, plus warnings."""
    out: dict[str, Any] = {"orphans": [], "cycles": [], "lint": {}, "exact": [], "similar": []}
    warnings: list[str] = []

    def attempt(name: str, fn: Any) -> None:
        try:
            fn()
        except (RuntimeError, json.JSONDecodeError, subprocess.TimeoutExpired) as error:
            warnings.append(f"{name}: {error}")

    if "closure" in lenses:
        attempt("bd orphans", lambda: out.update(orphans=[r.get("issue_id") or r.get("id") for r in bd_json(["orphans"], timeout) or []]))
    if "deps" in lenses:
        attempt("bd dep cycles", lambda: out.update(cycles=[[n if isinstance(n, str) else n.get("id") for n in c] for c in bd_json(["dep", "cycles"], timeout) or []]))
    if "metadata" in lenses:
        attempt("bd lint", lambda: out.update(lint={r["id"]: r.get("missing", []) for r in (bd_json(["lint"], timeout) or {}).get("results", [])}))
    if "duplicates" in lenses:
        attempt("bd duplicates", lambda: out.update(exact=parse_exact((bd_json(["duplicates"], timeout) or {}).get("groups", []))))
        attempt("bd find-duplicates", lambda: out.update(similar=parse_similar(bd_json(["find-duplicates", "--method", "mechanical"], timeout))))
    return out, warnings


def parse_exact(groups: list[dict[str, Any]]) -> list[dict[str, Any]]:
    parsed = []
    for group in groups:
        issues = group.get("issues") or []
        ids = [i.get("id") if isinstance(i, dict) else i for i in issues] or group.get("ids", [])
        parsed.append({"target": group.get("merge_target") or group.get("target") or (ids[0] if ids else None), "ids": ids})
    return parsed


def parse_similar(value: Any) -> list[dict[str, Any]]:
    pairs = value.get("pairs", []) if isinstance(value, dict) else value or []
    parsed = []
    for pair in pairs:
        a = pair.get("issue_a") or pair.get("a") or {}
        b = pair.get("issue_b") or pair.get("b") or {}
        parsed.append({"a": a.get("id") if isinstance(a, dict) else a, "b": b.get("id") if isinstance(b, dict) else b, "similarity": pair.get("similarity")})
    return parsed


def git_ref_state(slice_ids: list[str], graph: Graph) -> dict[str, bool]:
    state: dict[str, bool] = {}
    for bead in slice_ids:
        meta = metadata_of(graph.rows[bead])
        branch, worktree = meta.get("branch"), meta.get("worktree")
        if isinstance(branch, str) and branch:
            local = subprocess.run(["git", "rev-parse", "--verify", "--quiet", f"refs/heads/{branch}"], capture_output=True, check=False)
            remote = subprocess.run(["git", "rev-parse", "--verify", "--quiet", f"refs/remotes/origin/{branch}"], capture_output=True, check=False)
            state[f"branch:{branch}"] = local.returncode == 0 or remote.returncode == 0
        if isinstance(worktree, str) and worktree:
            state[f"worktree:{worktree}"] = Path(os.path.expanduser(worktree)).exists()
    return state


# ------------------------------------------------------------------- analysis


def analyze(
    rows: list[dict[str, Any]],
    slice_ids: list[str],
    lenses: list[str],
    now: dt.datetime,
    thresholds: dict[str, int],
    tools: dict[str, Any],
    git_refs: dict[str, bool],
    repo: Path,
    spec_paths: list[str],
) -> dict[str, Any]:
    graph = Graph(rows)
    slice_ids = [i for i in slice_ids if i in graph.rows]
    context = sorted({n for i in slice_ids for n in graph.neighbours(i)} - set(slice_ids))
    summary, status_found = check_status(slice_ids, graph, now, git_refs)
    checks = {
        "status": lambda: status_found,
        "stale": lambda: check_stale(slice_ids, graph, now, thresholds),
        "closure": lambda: check_closure(slice_ids, graph, tools["orphans"]),
        "hierarchy": lambda: check_hierarchy(slice_ids, graph),
        "deps": lambda: check_deps(slice_ids, graph, tools["cycles"]),
        "metadata": lambda: check_metadata(slice_ids, graph, tools["lint"]),
        "duplicates": lambda: check_duplicates(slice_ids, tools["exact"], tools["similar"]),
        "spec": lambda: check_spec(slice_ids, graph, repo, spec_paths),
    }
    lens_out = {}
    for lens in lenses:
        found = checks[lens]()
        judged = [c for c in found if not c["decided"]]
        lens_out[lens] = {"candidates": found, "shards": shard(judged, graph)}
    return {"slice": slice_ids, "context": context, "summary": summary, "lenses": lens_out}


def shard(judged: list[dict[str, Any]], graph: Graph, limit: int = SHARD_LIMIT) -> list[list[str]]:
    if not judged:
        return []
    if len(judged) <= limit:
        return [[c["fid"] for c in judged]]
    groups: dict[str, list[str]] = {}
    for c in judged:
        groups.setdefault(graph.root(c["id"]), []).append(c["fid"])
    shards: list[list[str]] = []
    for fids in groups.values():
        if shards and len(shards[-1]) + len(fids) <= limit:
            shards[-1].extend(fids)
        else:
            shards.extend(fids[i : i + limit] for i in range(0, len(fids), limit))
    return shards


def spawn_plan(result: dict[str, Any]) -> list[dict[str, Any]]:
    plan = []
    for lens, data in result["lenses"].items():
        for index, fids in enumerate(data["shards"]):
            tier = LENS_TIER[lens]
            plan.append({"lens": lens, "shard": index, "tier": tier, "agent": TIER_AGENT[tier], "candidates": len(fids), "findings_file": f"findings/{lens}-{index}.txt"})
    return plan


# ------------------------------------------------------------------ merge step


def merge(candidates: dict[str, Any], replies: list[dict[str, Any]]) -> dict[str, Any]:
    """Fold auditor replies into the decided candidates; returns the proposal.

    Each reply is {"lens", "shard", "findings"} for one spawn entry. A verdict counts only for a fid
    in that entry's shard, once. An op must target the candidate's own bead (or edge) inside the
    slice; anything else is kept as report-only. Extra findings are always report-only.
    """
    index = candidates.get("index") or {}
    in_slice = set(candidates.get("slice", []))
    verdicts: dict[str, dict[str, Any]] = {}
    duplicated: set[str] = set()
    extras: list[tuple[str, dict[str, Any]]] = []
    errors: list[str] = []
    for reply in replies:
        lens, shard = reply["lens"], reply["shard"]
        shards = candidates["lenses"].get(lens, {}).get("shards", [])
        allowed = set(shards[shard]) if 0 <= shard < len(shards) else set()
        for f in reply["findings"]:
            fid = f.get("fid")
            if not fid:
                extras.append((lens, f))
            elif fid not in allowed:
                errors.append(f"{lens}-{shard}: verdict for {fid}, which is not in this shard")
            elif fid in verdicts:
                duplicated.add(fid)
            else:
                verdicts[fid] = f
    for fid in sorted(duplicated):
        errors.append(f"{fid}: more than one verdict; left unjudged")
        verdicts.pop(fid, None)
    proposal: list[dict[str, Any]] = []
    unjudged: list[str] = []
    for lens, data in candidates["lenses"].items():
        for c in data["candidates"]:
            entry = {"fid": c["fid"], "lens": lens, "check": c["check"], "id": c["id"], "evidence": c["evidence"], "source": "script"}
            if c["decided"]:
                op = c["proposed_op"] if op_problem(c, c["proposed_op"], in_slice, index) is None else None
                proposal.append({**entry, "op": op, "confidence": "high"})
                continue
            verdict = verdicts.get(c["fid"])
            if verdict is None:
                unjudged.append(c["fid"])
                continue
            if verdict.get("verdict") == "reject":
                continue
            note = str(verdict.get("evidence", ""))
            op = verdict.get("op") if verdict.get("verdict") == "confirm" else None
            if op is None and verdict.get("verdict") == "confirm" and valid_op(c["proposed_op"]):
                op = c["proposed_op"]
            if op is not None:
                problem = op_problem(c, op, in_slice, index)
                if problem:
                    note = f"{note} [fix dropped: {problem}]".strip()
                    op = None
            proposal.append({**entry, "source": "auditor", "op": op, "confidence": verdict.get("confidence", "medium"), "note": note, "verdict": verdict.get("verdict")})
    seen: dict[str, int] = {}
    for lens, extra in extras:
        bead, check = str(extra.get("id", "?")), str(extra.get("check", "new"))
        base = f"{lens}:{check}:{bead}"
        seen[base] = seen.get(base, 0) + 1
        proposal.append({"fid": f"{base}#{seen[base]}", "lens": lens, "check": check, "id": bead, "evidence": {}, "source": "auditor-new", "op": None, "confidence": extra.get("confidence", "low"), "note": str(extra.get("evidence", "")), "verdict": "new"})
    return {"findings": proposal, "unjudged": unjudged, "errors": errors}


def mutated_bead(op: dict[str, Any]) -> str | None:
    return op.get("from") if op.get("op", "").startswith("dep-") else op.get("id")


def op_problem(c: dict[str, Any], op: Any, in_slice: set[str], index: dict[str, dict[str, Any]]) -> str | None:
    """Why OP may not run as the fix for candidate C, or None when it may.

    INDEX is the scan-time index of the whole ledger (see ledger_index).
    """
    if op is None:
        return None
    if not valid_op(op):
        return "not a valid op"
    kind, bead, check = op["op"], mutated_bead(op), f"{c['lens']}:{c['check']}"
    if kind not in OP_POLICY.get(check, ()):
        return f"{check} does not allow {kind}"
    evidence = c.get("evidence") or {}
    if kind.startswith("dep-"):
        if (op["from"], op["to"]) != (evidence.get("from"), evidence.get("to")):
            return "it changes a different edge"
        if kind == "dep-replace" and op.get("type", "related") != "related":
            return "a blocks edge may only become related"
    elif check == "duplicates:similar":
        if bead not in (evidence.get("pair") or []):
            return f"{bead} is not in the pair"
    elif bead != c["id"]:
        return f"it targets {bead}, not {c['id']}"
    if in_slice and bead not in in_slice:
        return f"{bead} is outside the slice"
    if kind == "update":
        fields = op["fields"]
        if set(fields) - {"status", "assignee"} or fields.get("status") != "open" or fields.get("assignee", "") != "":
            return "only a reclaim to open with no assignee is allowed"
    if kind == "set-metadata" and op["key"] != "execution_agent_type":
        return f"{check} sets only execution_agent_type"
    if kind == "set-parent":
        parent = index.get(op["value"])
        if parent is None or parent.get("type") not in CONTAINER_TYPES or parent.get("status") == "closed" or op["value"] == bead:
            return f"{op['value']} is not an open epic or feature"
    return None


def related_ids(f: dict[str, Any]) -> set[str]:
    """The beads whose state justified finding F's fix: its target, the op's other end and the evidence ids."""
    op, evidence = f.get("op") or {}, f.get("evidence") or {}
    ids = {mutated_bead(op), op.get("to"), op.get("value") if op.get("op") == "set-parent" else None, f.get("id")}
    for key in ("from", "to", "target", "parent"):
        value = evidence.get(key)
        ids.add(value.get("id") if isinstance(value, dict) else value)
    ids |= set(evidence.get("pair") or []) | set(evidence.get("open_blockers") or [])
    return {i for i in ids if isinstance(i, str)}


def row_hash(row: dict[str, Any]) -> str:
    text = json.dumps({k: row.get(k) for k in FINGERPRINT_KEYS}, sort_keys=True, default=str)
    return hashlib.sha256(text.encode()).hexdigest()[:16]


def ledger_index(rows: list[dict[str, Any]]) -> dict[str, dict[str, Any]]:
    """Type, status, parent and a state hash for every bead, kept with the scan for merge and render."""
    graph = Graph(rows)
    return {r["id"]: {"type": r.get("issue_type"), "status": r.get("status"), "parent": graph.parent.get(r["id"]), "hash": row_hash(r)} for r in rows}


def parse_reply(text: str) -> dict[str, Any] | None:
    """The last JSON object with a `findings` list in an auditor reply; fences and prose around it are ignored."""
    decoder = json.JSONDecoder()
    found = None
    index = text.find("{")
    while index != -1:
        try:
            value, end = decoder.raw_decode(text, index)
        except json.JSONDecodeError:
            index = text.find("{", index + 1)
            continue
        if isinstance(value, dict) and isinstance(value.get("findings"), list):
            found = value
        index = text.find("{", end)
    return found


def valid_op(op: Any) -> bool:
    """OP has a known kind, canonical ids and values that one batch line or argv can carry."""
    if not isinstance(op, dict):
        return False
    kind = op.get("op")

    def bead(value: Any) -> bool:
        return isinstance(value, str) and bool(ID_RE.fullmatch(value))

    def text(value: Any, required: bool = True) -> bool:
        return isinstance(value, str) and (bool(value.strip()) or not required) and not CONTROL_RE.search(value) and len(value) <= 2000

    if kind == "close":
        return bead(op.get("id")) and (op.get("reason") is None or text(op.get("reason")))
    if kind == "update":
        fields = op.get("fields")
        if not (bead(op.get("id")) and isinstance(fields, dict) and fields and set(fields) <= set(BATCH_UPDATE_KEYS)):
            return False
        checks = {
            "status": lambda v: v in STATUSES,
            "priority": lambda v: isinstance(v, int) and not isinstance(v, bool) and 0 <= v <= 4,
            "title": lambda v: text(v),
            "assignee": lambda v: text(v, required=False),
        }
        return all(checks[k](v) for k, v in fields.items())
    if kind == "dep-remove":
        return bead(op.get("from")) and bead(op.get("to"))
    if kind in ("dep-add", "dep-replace"):
        return bead(op.get("from")) and bead(op.get("to")) and op.get("type", "blocks") in DEP_TYPES
    if kind == "set-metadata":
        return bead(op.get("id")) and isinstance(op.get("key"), str) and bool(META_KEY_RE.fullmatch(op["key"])) and text(op.get("value"))
    if kind in ("add-label", "remove-label"):
        return bead(op.get("id")) and isinstance(op.get("value"), str) and bool(LABEL_RE.fullmatch(op["value"]))
    if kind == "set-parent":
        return bead(op.get("id")) and bead(op.get("value"))
    if kind == "comment":
        return bead(op.get("id")) and text(op.get("value"))
    return False


def report(candidates: dict[str, Any], proposal: dict[str, Any]) -> str:
    meta, summary, findings = candidates["meta"], candidates["summary"], proposal["findings"]
    with_op = [f for f in findings if f["op"]]
    lines = [
        f"# Ledger hygiene {meta['run_id']}",
        "",
        f"**Verdict:** {len(findings)} findings, {len(with_op)} with a proposed fix, {len(proposal['unjudged'])} unjudged"
        + (" -- STALE-READ, report only" if meta.get("stale_read") else "")
        + ".",
        f"Store: `{meta.get('store')}`. Slice: {summary['count']} beads ({json.dumps(summary['by_status'])}), filters {json.dumps(meta['filters'])}.",
    ]
    if meta.get("warnings"):
        lines += ["", "Warnings: " + "; ".join(meta["warnings"])]
    for lens in meta["lenses"]:
        rows = [f for f in findings if f["lens"] == lens]
        if lens == "status":
            lines += ["", "## status", "", f"Ready: {len(summary['ready'])}. In progress: " + (", ".join(f"{r['id']} ({r['age_days']}d, {r.get('assignee', '-')})" for r in summary["in_progress"]) or "none") + "."]
        if not rows:
            continue
        if lens != "status":
            lines += ["", f"## {lens}"]
        lines += ["", "| fid | finding | proposed fix | confidence | evidence |", "|---|---|---|---|---|"]
        for f in rows:
            evidence = f.get("note") or json.dumps(f["evidence"])[:160]
            lines.append(f"| `{f['fid']}` | {f['check']} | {describe_op(f['op'])} | {f['confidence']} | {cell(evidence)} |")
    if proposal["unjudged"]:
        lines += ["", "Unjudged (no auditor verdict): " + ", ".join(f"`{x}`" for x in proposal["unjudged"])]
    return "\n".join(lines) + "\n"


def cell(text: str) -> str:
    return str(text).replace("|", "\\|").replace("\n", " ")


def describe_op(op: dict[str, Any] | None) -> str:
    if not op:
        return "report only"
    kind = op["op"]
    if kind == "close":
        return f"close {op['id']}"
    if kind == "update":
        return f"update {op['id']} " + " ".join(f"{k}={v!r}" for k, v in op["fields"].items())
    if kind in ("dep-add", "dep-remove", "dep-replace"):
        return f"{kind} {op['from']} -> {op['to']}" + (f" ({op.get('type', 'blocks')})" if kind != "dep-remove" else "")
    if kind == "set-metadata":
        return f"metadata {op['id']} {op['key']}={op['value']}"
    return f"{kind} {op['id']} {op.get('value', '')}"


# ----------------------------------------------------------------- render step


def quote(value: Any) -> str:
    """One bd batch token: always double-quoted, with backslash and quote escaped."""
    text = str(value)
    if CONTROL_RE.search(text):
        raise ValueError(f"value not representable in bd batch: {text!r}")
    return '"' + text.replace("\\", "\\\\").replace('"', '\\"') + '"'


def encode(op: dict[str, Any]) -> tuple[list[str], list[list[str]]]:
    """Batch lines and argv lists for one op; raises ValueError for an op that is not valid."""
    if not valid_op(op):
        raise ValueError("not a valid op")
    kind = op["op"]
    if kind == "close":
        return [f"close {op['id']} {quote(op.get('reason') or 'ledger hygiene')}"], []
    if kind == "update":
        return ["update " + op["id"] + " " + " ".join(f"{k}={v}" if k == "priority" else f"{k}={quote(v)}" for k, v in op["fields"].items())], []
    if kind == "dep-add":
        return [f"dep add {op['from']} {op['to']} {op.get('type', 'blocks')}"], []
    if kind == "dep-remove":
        return [f"dep remove {op['from']} {op['to']}"], []
    if kind == "dep-replace":
        return [f"dep remove {op['from']} {op['to']}", f"dep add {op['from']} {op['to']} {op.get('type', 'related')}"], []
    if kind == "set-metadata":
        return [], [["bd", "update", op["id"], f"--set-metadata={op['key']}={op['value']}"]]
    if kind == "add-label":
        return [], [["bd", "update", op["id"], f"--add-label={op['value']}"]]
    if kind == "remove-label":
        return [], [["bd", "update", op["id"], f"--remove-label={op['value']}"]]
    if kind == "set-parent":
        return [], [["bd", "update", op["id"], f"--parent={op['value']}"]]
    return [], [["bd", "comments", "add", op["id"], "--", op["value"]]]


def survivor(c: dict[str, Any], op: dict[str, Any]) -> str | None:
    """The bead a duplicate close keeps open."""
    evidence = c.get("evidence") or {}
    if c["check"] == "exact":
        return evidence.get("target")
    others = [b for b in evidence.get("pair") or [] if b != op.get("id")]
    return others[0] if others else None


def render(proposal: dict[str, Any], approve: list[str], exclude: list[str], candidates: dict[str, Any], current: list[dict[str, Any]] | None = None) -> dict[str, Any]:
    """Batch lines and single commands for the approved findings of the scanned lenses.

    The lens, evidence and allowed op of each finding come from its scan candidate, so an edited
    proposal cannot widen a write. With CURRENT (a fresh export), a fix whose beads changed since the
    scan is dropped first; conflicts are then resolved over what is left: a duplicate close needs an
    open survivor that is not also closing, and a reparent may not target a container being closed.
    """
    lenses = candidates["meta"]["lenses"]
    approved = set(lenses) if "all" in approve else set(approve) & set(lenses)
    by_cand = {c["fid"]: {**c, "lens": lens} for lens, d in candidates["lenses"].items() for c in d["candidates"]}
    in_slice, index = set(candidates.get("slice", [])), candidates.get("index") or {}
    valid: list[tuple[dict[str, Any], list[str], list[list[str]]]] = []
    rejected: list[dict[str, str]] = []
    for f in proposal["findings"]:
        op = f.get("op")
        if not op or f["fid"] in exclude or f.get("source") == "auditor-new":
            continue
        c = by_cand.get(f["fid"])
        if c is None:
            rejected.append({"fid": f["fid"], "reason": "not a candidate of this scan"})
            continue
        if c["lens"] not in approved:
            continue
        problem = op_problem(c, op, in_slice, index)
        if problem:
            rejected.append({"fid": f["fid"], "reason": problem})
            continue
        try:
            lines, argv = encode(op)
        except ValueError as error:
            rejected.append({"fid": f["fid"], "reason": str(error)})
            continue
        valid.append(({**c, "op": op}, lines, argv))
    changed: list[str] = []
    if current is not None:
        changed = changed_since_scan({"findings": [c for c, _, _ in valid]}, [c["fid"] for c, _, _ in valid], index, current)
        valid = [v for v in valid if v[0]["fid"] not in changed]
    status_now = {r["id"]: r.get("status") for r in current} if current is not None else {k: v.get("status") for k, v in index.items()}
    closing = {c["op"]["id"] for c, _, _ in valid if c["op"]["op"] == "close"}
    out: dict[str, Any] = {"batch": [], "commands": [], "applied": [], "rejected": rejected, "changed_since_scan": changed}
    for c, lines, argv in valid:
        op, problem = c["op"], None
        if c["lens"] == "duplicates":
            keep = survivor(c, op)
            if keep in closing or status_now.get(keep or "", "closed") == "closed":
                problem = f"its survivor {keep} is closed or also being closed"
        if op["op"] == "set-parent" and op["value"] in closing:
            problem = f"its new parent {op['value']} is being closed"
        if problem:
            rejected.append({"fid": c["fid"], "reason": problem})
            continue
        out["batch"] += lines
        out["commands"] += argv
        out["applied"].append(c["fid"])
    return out


def changed_since_scan(proposal: dict[str, Any], fids: list[str], index: dict[str, dict[str, Any]], current: list[dict[str, Any]]) -> list[str]:
    """The approved fids where a bead that justified the fix, or a child of its target, changed since the scan."""
    now = ledger_index(current)
    by_fid = {f["fid"]: f for f in proposal["findings"]}
    changed = []
    for fid in fids:
        f = by_fid[fid]
        target = mutated_bead(f["op"])
        ids = related_ids(f)
        ids |= {i for i, v in index.items() if v.get("parent") == target} | {i for i, v in now.items() if v.get("parent") == target}
        if any((index.get(i) or {}).get("hash") != (now.get(i) or {}).get("hash") for i in ids):
            changed.append(fid)
    return changed


# ------------------------------------------------------------------------- cli


def add_filter_args(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--label", help="any of these labels (comma list)")
    parser.add_argument("--label-all", help="all of these labels")
    parser.add_argument("--no-label", help="none of these labels")
    parser.add_argument("--under", help="only this bead's subtree")
    parser.add_argument("--depth", type=int, help="with --under: 1 = direct children; default all descendants")
    parser.add_argument("--id", help="explicit bead ids (comma list)")
    parser.add_argument("--type", help="bead types (comma list)")
    parser.add_argument("--status", help="statuses (comma list); default open,in_progress,blocked")
    parser.add_argument("--priority", help="N or N-M")
    parser.add_argument("--assignee")
    parser.add_argument("--mine", action="store_true", help="assignee = BD_ACTOR")
    parser.add_argument("--since", help="updated after DATE or commit SHA")
    parser.add_argument("--closed-within", type=int, help="closed in the last N days (closure audit)")
    parser.add_argument("--text", help="title substring")


def cmd_scan(args: argparse.Namespace) -> int:
    now = parse_time(args.now) if args.now else dt.datetime.now(dt.UTC)
    if now is None:
        raise RuntimeError(f"--now {args.now}: not an ISO timestamp")
    lenses = split_list(args.lenses) or list(LENSES)
    unknown = [lens for lens in lenses if lens not in LENSES]
    if unknown:
        raise RuntimeError(f"unknown lenses: {', '.join(unknown)}")
    thresholds = {k: getattr(args, k) for k in DEFAULT_THRESHOLDS}
    filters = resolve_filters(args, now)
    run_dir = Path(args.run_dir)
    (run_dir / "findings").mkdir(parents=True, exist_ok=True)
    rows = load_export(args.timeout)
    graph = Graph(rows)
    slice_ids = select_slice(filters, graph, args.timeout)
    tools, warnings = tool_outputs(lenses, args.timeout)
    git_refs = git_ref_state(slice_ids, graph) if "status" in lenses else {}
    result = analyze(rows, slice_ids, lenses, now, thresholds, tools, git_refs, Path(args.repo), split_list(args.spec))
    where = bd_json(["where"], args.timeout) or {}
    result["meta"] = {
        "run_id": run_dir.name,
        "store": where.get("path"),
        "now": now.isoformat(),
        "filters": filters,
        "lenses": lenses,
        "thresholds": thresholds,
        "stale_read": args.stale_read,
        "warnings": warnings,
    }
    result["spawn"] = spawn_plan(result)
    result["index"] = ledger_index(rows)
    (run_dir / "candidates.json").write_text(json.dumps(result, indent=1), encoding="utf-8")
    keep = set(result["slice"]) | set(result["context"])
    with (run_dir / "slice.jsonl").open("w", encoding="utf-8") as handle:
        for row in rows:
            if row["id"] in keep:
                handle.write(json.dumps({**row, "in_slice": row["id"] in result["slice"]}) + "\n")
    counts = {
        lens: {"decided": sum(c["decided"] for c in d["candidates"]), "needs_judgment": sum(not c["decided"] for c in d["candidates"])}
        for lens, d in result["lenses"].items()
    }
    print(json.dumps({"run_dir": str(run_dir), "store": result["meta"]["store"], "slice": len(result["slice"]), "context": len(result["context"]), "counts": counts, "spawn": result["spawn"], "warnings": warnings}, indent=1))
    return 0


def read_json(path: Path) -> Any:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        raise RuntimeError(f"{path}: cannot read run file ({error}); re-run the step that writes it") from error


def build_proposal(run_dir: Path, candidates: dict[str, Any]) -> dict[str, Any]:
    """Merge the planned findings files of RUN_DIR; the same result for merge and render."""
    replies: list[dict[str, Any]] = []
    errors: list[str] = []
    planned = {s["findings_file"]: s for s in candidates.get("spawn", [])}
    for name, entry in planned.items():
        path = run_dir / name
        value = parse_reply(path.read_text(encoding="utf-8")) if path.exists() else None
        if value is None:
            errors.append(f"{name}: missing, or no findings JSON in the reply")
            continue
        replies.append({"lens": entry["lens"], "shard": entry["shard"], "findings": [i for i in value["findings"] if isinstance(i, dict)]})
    unplanned = sorted(p.name for p in (run_dir / "findings").glob("*") if f"findings/{p.name}" not in planned)
    errors += [f"findings/{name}: not in the spawn plan; ignored" for name in unplanned]
    proposal = merge(candidates, replies)
    proposal["errors"] = errors + proposal["errors"]
    return proposal


def cmd_merge(args: argparse.Namespace) -> int:
    run_dir = Path(args.run_dir)
    candidates = read_json(run_dir / "candidates.json")
    proposal = build_proposal(run_dir, candidates)
    (run_dir / "proposed.json").write_text(json.dumps(proposal, indent=1), encoding="utf-8")
    (run_dir / "report.md").write_text(report(candidates, proposal), encoding="utf-8")
    per_lens: dict[str, int] = {}
    for f in proposal["findings"]:
        if f["op"]:
            per_lens[f["lens"]] = per_lens.get(f["lens"], 0) + 1
    print(json.dumps({"report": str(run_dir / "report.md"), "findings": len(proposal["findings"]), "fixes_per_lens": per_lens, "unjudged": len(proposal["unjudged"]), "errors": proposal["errors"]}, indent=1))
    return 0


def cmd_render(args: argparse.Namespace) -> int:
    run_dir = Path(args.run_dir)
    candidates = read_json(run_dir / "candidates.json")
    meta = candidates["meta"]
    if meta.get("stale_read"):
        raise RuntimeError("run is STALE-READ: re-scan after a successful bd dolt pull before applying")
    store = (bd_json(["where"], args.timeout) or {}).get("path")
    if store != meta.get("store"):
        raise RuntimeError(f"bd now resolves store {store}, but the scan read {meta.get('store')}: run from the scanned repository")
    proposal = build_proposal(run_dir, candidates)
    if proposal != read_json(run_dir / "proposed.json"):
        raise RuntimeError("proposed.json no longer matches the findings files: re-run merge and show the report again")
    out = render(proposal, split_list(args.approve), split_list(args.exclude), candidates, load_export(args.timeout))
    changed = out["changed_since_scan"]
    (run_dir / "proposed.batch").write_text("".join(line + "\n" for line in out["batch"]), encoding="utf-8")
    (run_dir / "commands.json").write_text(json.dumps(out["commands"], indent=1), encoding="utf-8")
    print(json.dumps({"batch_file": str(run_dir / "proposed.batch") if out["batch"] else None, "batch_lines": len(out["batch"]), "commands": out["commands"], "applied": out["applied"], "rejected": out["rejected"], "changed_since_scan": changed}, indent=1))
    return 2 if changed or out["rejected"] else 0


def default_run_dir() -> str:
    result = subprocess.run(["git", "rev-parse", "--git-common-dir"], capture_output=True, text=True, check=False)
    git_dir = Path(result.stdout.strip() or ".git").resolve()
    stamp = dt.datetime.now().strftime("%Y%m%d-%H%M%S")
    return str(git_dir / "agent-scratch" / "beads-hygiene" / f"{stamp}-{uuid.uuid4().hex[:6]}")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="beads-hygiene pre-pass, merge and render")
    sub = parser.add_subparsers(dest="command", required=True)
    scan = sub.add_parser("scan", help="select the slice and run the mechanical checks")
    scan.add_argument("--run-dir", default=None)
    scan.add_argument("--lenses", help=f"comma list of {', '.join(LENSES)}; default all")
    add_filter_args(scan)
    for key, value in DEFAULT_THRESHOLDS.items():
        scan.add_argument(f"--{key.replace('_', '-')}", dest=key, type=int, default=value)
    scan.add_argument("--spec", help="extra spec paths for the spec lens (comma list)")
    scan.add_argument("--repo", default=".", help="repository root for spec paths")
    scan.add_argument("--stale-read", action="store_true", help="bd dolt pull failed: mark the run report-only")
    scan.add_argument("--now", help=argparse.SUPPRESS)
    scan.add_argument("--timeout", type=float, default=DEFAULT_TIMEOUT)
    for name, text in (("merge", "fold auditor findings into proposed.json and report.md"), ("render", "write proposed.batch and commands.json for approved lenses")):
        p = sub.add_parser(name, help=text)
        p.add_argument("--run-dir", required=True)
        p.add_argument("--timeout", type=float, default=DEFAULT_TIMEOUT)
        if name == "render":
            p.add_argument("--approve", required=True, help="comma list of lenses, or all")
            p.add_argument("--exclude", help="finding ids to leave out (comma list)")
    args = parser.parse_args(argv)
    if args.command == "scan" and not args.run_dir:
        args.run_dir = default_run_dir()
    try:
        return {"scan": cmd_scan, "merge": cmd_merge, "render": cmd_render}[args.command](args)
    except (RuntimeError, ValueError, OSError, subprocess.TimeoutExpired) as error:
        print(json.dumps({"error": str(error)}), file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
