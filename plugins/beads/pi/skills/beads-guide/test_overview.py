#!/usr/bin/env python3
"""Tests for the beads ledger overview script."""

from __future__ import annotations

import contextlib
import datetime as dt
import importlib.util
import io
import json
import re
import signal
import subprocess
import sys
import unittest
from pathlib import Path
from typing import Any
from unittest import mock

MODULE_PATH = Path(__file__).with_name("overview.py")
SPEC = importlib.util.spec_from_file_location("beads_overview", MODULE_PATH)
assert SPEC and SPEC.loader
ov = importlib.util.module_from_spec(SPEC)
# `@dataclass` looks its class's module up in sys.modules (Python 3.14 fails without it).
sys.modules[SPEC.name] = ov
SPEC.loader.exec_module(ov)

NOW = dt.datetime(2026, 12, 4, 12, 0, tzinfo=dt.UTC)
ACTOR = "pi/aaaa1111"
OTHER = "opencode/7f3c09"


def iso(delta_minutes: float) -> str:
    """A timestamp `delta_minutes` from NOW (negative is the past)."""
    return (NOW + dt.timedelta(minutes=delta_minutes)).strftime("%Y-%m-%dT%H:%M:%SZ")


def row(bead: str, issue_type: str = "task", status: str = "open", parent: str | None = None, blocks: tuple[str, ...] = (), **extra: Any) -> dict[str, Any]:
    deps = []
    if parent:
        deps.append({"issue_id": bead, "depends_on_id": parent, "type": "parent-child"})
    deps += [{"issue_id": bead, "depends_on_id": b, "type": "blocks"} for b in blocks]
    data = {"id": bead, "title": extra.pop("title", bead), "issue_type": issue_type, "status": status, "priority": 2, "updated_at": iso(-5), "dependencies": deps}
    data.update(extra)
    return data


def feature(root: str, epic: str, title: str, steps: dict[str, str] | None = None, signoff: bool = True, **extra: Any) -> list[dict[str, Any]]:
    """A beads-feature molecule: root plus steps chained as the formula chains them."""
    state = {"design": "closed", "implement": "open", "docs": "open", "review": "open", "signoff": "open", "deliver": "open"}
    state.update(steps or {})
    names = ["design", "implement", "docs", "review", *(["signoff"] if signoff else []), "deliver"]
    rows = [row(root, "molecule", extra.pop("status", "open"), parent=epic, title=title, **extra)]
    previous = None
    for name in names:
        blocks = [previous] if previous else []
        if name == "signoff":
            blocks.append(f"{root}.gate-signoff")
        rows.append(row(f"{root}.{name}", "task", state[name], parent=root, blocks=tuple(blocks), labels=[f"feature:{name}"], title=f"{name} {title}"))
        previous = f"{root}.{name}"
    if signoff:
        rows.append(row(f"{root}.gate-signoff", "gate", "open", parent=root, await_type="human", created_at=iso(-600)))
    return rows


def fixture() -> list[dict[str, Any]]:
    rows = [row("hp-42", "epic", title="Ledger overview")]
    rows += feature("hp-42.render", "hp-42", "Markdown renderer", {"implement": "in_progress"}, status="in_progress", assignee=ACTOR, lease_expires_at=iso(3), heartbeat_at=iso(-2))
    rows += [
        row("hp-42.render.implement.1", "task", "closed", parent="hp-42.render.implement", closed_at=iso(-60), assignee=ACTOR),
        row("hp-42.render.implement.2", "task", "in_progress", parent="hp-42.render.implement", title="Bead table", assignee=ACTOR, lease_expires_at=iso(3), heartbeat_at=iso(-2)),
        row("hp-42.render.implement.3", "task", "open", parent="hp-42.render.implement", title="Escape titles"),
    ]
    rows += feature("hp-42.mermaid", "hp-42", "Mermaid diagram", {"design": "open"})
    rows += [row("hp-42.mermaid.implement.1", "task", "open", parent="hp-42.mermaid.implement", blocks=("hp-42.render.implement.3",), title="Draw nodes")]
    rows += feature(
        "hp-42.tools", "hp-42", "Harness tools",
        {"implement": "closed", "docs": "closed", "review": "in_progress"},
        status="in_progress", assignee=OTHER, updated_at=iso(-180),
    )
    rows += [row("hp-42.tools.review.1", "task", "open", parent="hp-42.tools.review", title="Missing timeout")]
    rows += feature("hp-42.cmd", "hp-42", "Slash command", {"implement": "closed", "docs": "closed", "review": "closed"})
    rows += [
        row("hp-57", "task", "deferred", title="Bump bd", defer_until=iso(60 * 24 * 6)),
        row("hp-61", "bug", "open", title="Flaky test", labels=["flaky", "ci"]),
        row("hp-62", "task", "blocked", title="Waiting on vendor", labels=["ci"]),
    ]
    return rows


def build(rows: list[dict[str, Any]] | None = None, git: Any = None, **opts: Any) -> dict[str, Any]:
    ledger = ov.Ledger(rows if rows is not None else fixture())
    return ov.build(ledger, ov.Options(**{"actor": ACTOR, **opts}), git or ov.GitView(repo="harness-plugins"), ov.PrLookup(), NOW)


class LedgerTests(unittest.TestCase):
    def test_kinds_follow_the_molecule_shape(self) -> None:
        ledger = ov.Ledger(fixture())
        self.assertEqual(ledger.kind("hp-42"), "epic")
        self.assertEqual(ledger.kind("hp-42.render"), "feature")
        self.assertEqual(ledger.kind("hp-42.render.implement"), "step")
        self.assertEqual(ledger.kind("hp-42.render.gate-signoff"), "gate")
        self.assertEqual(ledger.kind("hp-42.render.implement.2"), "task")
        self.assertEqual(ledger.step_of("hp-42.render.implement.2"), "implement")

    def test_a_task_labelled_like_a_step_under_a_step_stays_a_task(self) -> None:
        rows = fixture()
        rows.append(row("hp-42.render.implement.9", "task", parent="hp-42.render.implement", labels=["feature:implement"]))
        self.assertEqual(ov.Ledger(rows).kind("hp-42.render.implement.9"), "task")

    def test_nested_steps_classify_through_their_parents(self) -> None:
        rows = [row("a", "epic"), *feature("a.f", "a", "Nested")]
        ledger = ov.Ledger(rows)
        self.assertEqual(ledger.kind("a.f.design"), "step")
        self.assertEqual(ledger.kind("a.f.deliver"), "step")
        self.assertEqual(ledger.step_of("a.f.deliver"), "deliver")

    def test_cyclic_parent_links_between_steps_are_a_malformed_hierarchy(self) -> None:
        rows = [
            row("loop.a", "task", parent="loop.b", labels=["feature:design"]),
            row("loop.b", "task", parent="loop.c", labels=["feature:implement"]),
            row("loop.c", "task", parent="loop.a", labels=["feature:docs"]),
        ]
        ledger = ov.Ledger(rows)
        with self.assertRaises(ov.MalformedHierarchy) as caught:
            ledger.kind("loop.a")
        self.assertEqual(str(caught.exception), "malformed hierarchy: parent links form a cycle: loop.a -> loop.b -> loop.c -> loop.a")
        # The failed attempt leaves no half-state: a retry reports the same cycle.
        with self.assertRaises(ov.MalformedHierarchy):
            ledger.kind("loop.b")

    def test_a_cycle_among_beads_that_are_not_steps_is_not_an_error(self) -> None:
        ledger = ov.Ledger([row("x", "task", parent="y"), row("y", "task", parent="x")])
        self.assertEqual((ledger.kind("x"), ledger.kind("y")), ("task", "task"))

    def test_a_deep_chain_of_steps_classifies_without_recursion(self) -> None:
        # Deeper than the default recursion limit of 1000.
        depth = 1500
        rows = [row("top", "feature")]
        rows += [row(f"s{i}", "task", parent="top" if i == 0 else f"s{i - 1}", labels=["feature:design"]) for i in range(depth)]
        ledger = ov.Ledger(rows)
        self.assertEqual(ledger.kind("s0"), "step")
        self.assertEqual(ledger.kind(f"s{depth - 1}"), "task")

    def test_a_deep_cycle_of_steps_is_a_malformed_hierarchy(self) -> None:
        depth = 1500
        rows = [row(f"s{i}", "task", parent=f"s{(i + 1) % depth}", labels=["feature:design"]) for i in range(depth)]
        with self.assertRaises(ov.MalformedHierarchy):
            ov.Ledger(rows).kind("s0")

    def test_steps_are_in_formula_order(self) -> None:
        ledger = ov.Ledger(fixture())
        self.assertEqual([ledger.step_name(s) for s in ledger.steps("hp-42.render")], ["design", "implement", "docs", "review", "signoff", "deliver"])

    def test_external_blockers_skip_the_step_chain_and_gates(self) -> None:
        ledger = ov.Ledger(fixture())
        self.assertEqual(ledger.open_blockers("hp-42.mermaid.docs"), ["hp-42.mermaid.implement"])
        self.assertEqual(ledger.external_blockers("hp-42.mermaid.docs"), [])
        self.assertEqual(ledger.external_blockers("hp-42.cmd.signoff"), [])
        self.assertEqual(ledger.external_blockers("hp-42.mermaid.implement.1"), ["hp-42.render.implement.3"])


class ScopeTests(unittest.TestCase):
    def test_current_is_the_epic_of_the_actors_claim(self) -> None:
        label, roots = ov.resolve_scope(ov.Ledger(fixture()), ov.Options(actor=ACTOR), None)
        self.assertEqual(roots, ["hp-42"])
        self.assertEqual(label, "current: hp-42")

    def test_a_claim_under_the_sessions_pre_upgrade_actor_still_picks_the_current_epic(self) -> None:
        upgraded = ACTOR.replace("/", "/pace/", 1)
        _, roots = ov.resolve_scope(ov.Ledger(fixture()), ov.Options(actor=upgraded, legacy_actor=ov.legacy_actor(upgraded, "pace")), "main")
        self.assertEqual(roots, ["hp-42"])
        self.assertIsNone(ov.legacy_actor(upgraded, "elsewhere"))

    def test_current_falls_back_to_the_branch(self) -> None:
        _, roots = ov.resolve_scope(ov.Ledger(fixture()), ov.Options(actor="pi/nobody"), "pi/agent/hp-42.mermaid")
        self.assertEqual(roots, ["hp-42"])

    def test_no_current_epic_lists_open_epics(self) -> None:
        with self.assertRaises(ov.NoCurrentEpic) as caught:
            ov.resolve_scope(ov.Ledger(fixture()), ov.Options(actor="pi/nobody"), "main")
        self.assertEqual([e["id"] for e in caught.exception.epics], ["hp-42"])
        self.assertIn("branch main names no bead", str(caught.exception))

    def test_a_bead_id_scopes_its_subtree(self) -> None:
        result = build(scope="hp-42.render")
        self.assertEqual(result["roots"], ["hp-42.render"])
        self.assertEqual([g["cards"][0]["id"] for g in result["feature_groups"]], ["hp-42.render"])

    def test_unknown_bead_is_an_error(self) -> None:
        with self.assertRaises(ValueError):
            ov.resolve_scope(ov.Ledger(fixture()), ov.Options(scope="hp-999"), None)

    def test_all_includes_beads_without_a_parent(self) -> None:
        result = build(scope="all")
        self.assertEqual({r["bead"] for r in result["other"]}, {"hp-57", "hp-61", "hp-62"})
        self.assertEqual(build()["other"], [])


class FreshnessTests(unittest.TestCase):
    def test_a_live_lease_is_fresh(self) -> None:
        fresh = ov.freshness({"lease_expires_at": iso(3), "heartbeat_at": iso(-2)}, NOW, 2)
        self.assertEqual((fresh["source"], fresh["stale"], fresh["text"]), ("lease", False, "2m ago"))

    def test_an_expired_lease_is_stale(self) -> None:
        fresh = ov.freshness({"lease_expires_at": iso(-11), "heartbeat_at": iso(-41)}, NOW, 2)
        self.assertTrue(fresh["stale"])
        self.assertEqual(fresh["text"], "41m ago, lease expired 11m ago")

    def test_without_a_lease_the_last_update_counts(self) -> None:
        self.assertEqual(ov.freshness({"updated_at": iso(-60)}, NOW, 2), {"source": "updated", "age": "1h", "stale": False, "text": "~1h ago"})
        self.assertTrue(ov.freshness({"updated_at": iso(-180)}, NOW, 2)["stale"])


class SectionTests(unittest.TestCase):
    def test_needs_you_only_once_the_gate_is_the_last_blocker(self) -> None:
        result = build()
        self.assertEqual([n["gate"] for n in result["needs_you"]], ["hp-42.cmd.gate-signoff"])
        self.assertEqual(result["needs_you"][0]["resolve"], "bd gate resolve hp-42.cmd.gate-signoff")

    def test_agents_group_by_actor_with_step_and_branch(self) -> None:
        git = ov.GitView(repo="r", agent_branches={"hp-42.render": "pi/agent/hp-42.render"})
        agents = build(git=git)["agents"]
        self.assertEqual([(a["actor"], a["bead"], a["step"]) for a in agents], [
            (OTHER, "hp-42.tools", "review"),
            (ACTOR, "hp-42.render", "implement"),
            (ACTOR, "hp-42.render.implement.2", "implement"),
        ])
        self.assertEqual(agents[2]["branch"], "pi/agent/hp-42.render")
        self.assertTrue(agents[0]["freshness"]["stale"])

    def test_blocked_groups_by_feature_and_lists_stale_and_deferred(self) -> None:
        blocked = build(scope="all")["blocked"]
        rows = {(b["bead"], b["why"]) for b in blocked}
        self.assertIn(("hp-42.mermaid", "blocking dependency"), rows)
        self.assertIn(("hp-42.tools", "stale claim"), rows)
        self.assertIn(("hp-57", "deferred"), rows)
        self.assertIn(("hp-62", "marked blocked"), rows)
        mermaid = next(b for b in blocked if b["bead"] == "hp-42.mermaid")
        self.assertEqual(mermaid["by"], ["hp-42.render.implement.3"])
        self.assertEqual(mermaid["waiting"], ["hp-42.mermaid.implement.1"])
        self.assertNotIn("hp-42.mermaid.docs", {b["bead"] for b in blocked})

    def test_cards_carry_steps_tasks_findings_and_gates(self) -> None:
        cards = {c["id"]: c for g in build()["feature_groups"] for c in g["cards"]}
        render = cards["hp-42.render"]
        self.assertEqual([s["state"] for s in render["steps"]][:2], ["closed", "in_progress"])
        self.assertEqual([t["status"] for t in render["tasks"]], ["in_progress", "open"])
        self.assertEqual((render["tasks_done"], render["tasks_total"]), (1, 3))
        self.assertEqual(render["unblocks"], ["hp-42.mermaid.implement.1"])
        self.assertEqual(cards["hp-42.tools"]["findings"][0]["title"], "Missing timeout")
        self.assertEqual(cards["hp-42.cmd"]["state"], "needs_you")
        self.assertEqual(cards["hp-42.cmd"]["gates"], ["hp-42.cmd.gate-signoff"])
        self.assertEqual(cards["hp-42.mermaid"]["state"], "blocked")

    def test_big_scopes_fold_untouched_features_into_one_line(self) -> None:
        rows = fixture() + [row("hp-70", "epic", title="Later")] + feature("hp-70.a", "hp-70", "Untouched", {"design": "open"})
        groups = {g["epic"]: g for g in build(rows, scope="epics")["feature_groups"]}
        self.assertEqual(groups["hp-70"]["inactive"], ["hp-70.a"])
        self.assertEqual(groups["hp-70"]["cards"], [])
        epic = {g["epic"]: g for g in build(rows, scope="hp-70")["feature_groups"]}
        self.assertEqual([c["id"] for c in epic["hp-70"]["cards"]], ["hp-70.a"])

    def test_recently_done_keeps_the_last_day(self) -> None:
        rows = fixture() + [row("hp-42.old", "task", "closed", parent="hp-42", closed_at=iso(-60 * 30))]
        done = [r["bead"] for r in build(rows)["recently_done"]]
        self.assertIn("hp-42.render.implement.1", done)
        self.assertNotIn("hp-42.old", done)

    def test_filters_give_a_flat_list(self) -> None:
        tasks = build(scope="all", types=["task"])["filtered"]
        self.assertIn("hp-42.render.implement.3", {r["bead"] for r in tasks})
        self.assertEqual(next(r for r in tasks if r["bead"] == "hp-42.render.implement.3")["parent"], "hp-42.render.implement")
        features = {r["bead"] for r in build(scope="all", types=["feature"])["filtered"]}
        self.assertEqual(features, {"hp-42.render", "hp-42.mermaid", "hp-42.tools", "hp-42.cmd"})
        both = build(scope="all", labels=["ci", "flaky"])["filtered"]
        self.assertEqual([r["bead"] for r in both], ["hp-61"])
        self.assertNotIn("diagrams", build(scope="all", labels=["ci"]))

    def test_closed_beads_are_hidden_unless_asked(self) -> None:
        cards = [c["id"] for g in build(scope="all")["feature_groups"] for c in g["cards"]]
        self.assertEqual(len(cards), len(set(cards)))
        tasks = build(scope="all", types=["task"])["filtered"]
        self.assertNotIn("hp-42.render.implement.1", {r["bead"] for r in tasks})
        tasks = build(scope="all", types=["task"], closed=True)["filtered"]
        self.assertIn("hp-42.render.implement.1", {r["bead"] for r in tasks})


class ReviewPassOneTests(unittest.TestCase):
    """Regressions from code-reviewer pass 1 on PR #284."""

    def test_a_step_blocked_from_another_feature_makes_its_feature_blocked(self) -> None:
        rows = fixture()
        review = next(r for r in rows if r["id"] == "hp-42.tools.review")
        review["dependencies"].append({"issue_id": "hp-42.tools.review", "depends_on_id": "hp-42.render.implement.3", "type": "blocks"})
        blocked = {b["bead"]: b for b in build(rows)["blocked"] if b["why"] == "blocking dependency"}
        self.assertEqual(blocked["hp-42.tools"]["by"], ["hp-42.render.implement.3"])
        self.assertEqual(blocked["hp-42.tools"]["waiting"], ["hp-42.tools.review"])
        self.assertNotIn("hp-42.cmd", blocked)

    def test_map_keeps_open_tasks_under_a_closed_step(self) -> None:
        rows = fixture() + [row("hp-42.cmd.implement.7", "task", "open", parent="hp-42.cmd.implement", title="Late task")]
        diagram = build(rows)["diagrams"][0]["mermaid"]
        self.assertIn("hp-42.cmd.implement.7 · task", diagram)
        self.assertNotIn("hp-42.cmd.implement<br/>", diagram)

    def test_a_gate_with_an_open_prerequisite_does_not_need_you(self) -> None:
        rows = fixture()
        gate = next(r for r in rows if r["id"] == "hp-42.cmd.gate-signoff")
        gate["dependencies"].append({"issue_id": "hp-42.cmd.gate-signoff", "depends_on_id": "hp-61", "type": "blocks"})
        self.assertEqual(build(rows)["needs_you"], [])

    def test_label_alone_matches_steps_and_type_task_does_not(self) -> None:
        steps = {r["bead"] for r in build(scope="all", labels=["feature:implement"])["filtered"]}
        self.assertEqual(steps, {"hp-42.render.implement", "hp-42.mermaid.implement"})
        tasks = {r["bead"] for r in build(scope="all", types=["task"])["filtered"]}
        self.assertNotIn("hp-42.render.implement", tasks)
        typed = {r["bead"] for r in build(scope="all", types=["step"])["filtered"]}
        self.assertIn("hp-42.render.implement", typed)

    def test_sigterm_kills_the_running_child(self) -> None:
        child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"])
        try:
            with mock.patch.object(ov, "_CHILD", child), self.assertRaises(SystemExit) as caught:
                ov.terminate(signal.SIGTERM, None)
            self.assertEqual(caught.exception.code, 128 + signal.SIGTERM)
            self.assertIsNotNone(child.wait(timeout=5))
        finally:
            if child.poll() is None:
                child.kill()

    def test_run_clears_the_child_and_reports_a_timeout(self) -> None:
        done = ov.run([sys.executable, "-c", "print('hi')"], 10)
        self.assertEqual((done.returncode, done.stdout.strip()), (0, "hi"))
        self.assertIsNone(ov._CHILD)
        self.assertIsNone(ov.run([sys.executable, "-c", "import time; time.sleep(5)"], 0.2))
        self.assertIsNone(ov.run(["no-such-binary-for-overview"], 1))


class ReviewPassTwoTests(unittest.TestCase):
    """Regressions from code-reviewer pass 2 on PR #284."""

    def test_another_features_gate_is_a_blocker(self) -> None:
        rows = fixture()
        task = next(r for r in rows if r["id"] == "hp-42.mermaid.implement.1")
        task["dependencies"].append({"issue_id": task["id"], "depends_on_id": "hp-42.cmd.gate-signoff", "type": "blocks"})
        blocked = {b["bead"]: b for b in build(rows, scope="hp-42.mermaid")["blocked"]}
        self.assertIn("hp-42.cmd.gate-signoff", blocked["hp-42.mermaid"]["by"])
        ledger = ov.Ledger(rows)
        self.assertEqual(ledger.external_blockers("hp-42.cmd.signoff"), [])

    def test_a_closed_tasks_dependency_does_not_block_its_feature(self) -> None:
        rows = fixture()
        done = next(r for r in rows if r["id"] == "hp-42.render.implement.1")
        done["dependencies"].append({"issue_id": done["id"], "depends_on_id": "hp-61", "type": "blocks"})
        result = build(rows)
        render = next(c for g in result["feature_groups"] for c in g["cards"] if c["id"] == "hp-42.render")
        self.assertEqual(render["blocked_by"], [])
        self.assertEqual(render["state"], "in_progress")
        self.assertEqual(ov.node_state(ov.Ledger(rows), "hp-42.render", {}, set()), "wip")

    def test_a_claim_outside_any_epic_does_not_shadow_the_branch(self) -> None:
        rows = fixture() + [row("hp-90", "task", "in_progress", title="Loose", assignee="pi/z")]
        ledger = ov.Ledger(rows)
        _, roots = ov.resolve_scope(ledger, ov.Options(actor="pi/z"), "pi/agent/hp-42.mermaid")
        self.assertEqual(roots, ["hp-42"])
        _, roots = ov.resolve_scope(ledger, ov.Options(actor="pi/z"), "main")
        self.assertEqual(roots, ["hp-90"])

    def test_markdown_escapes_tildes_and_mermaid_keeps_literal_entities(self) -> None:
        self.assertEqual(ov.md("~~gone~~"), "\\~\\~gone\\~\\~")
        self.assertEqual(ov.mermaid_text("say #quot; not"), "say #35;quot; not")


class ReviewPassThreeTests(unittest.TestCase):
    """Regressions from code-reviewer pass 3 on PR #284."""

    def test_a_dependency_missing_from_the_export_stays_open(self) -> None:
        rows = fixture()
        gate = next(r for r in rows if r["id"] == "hp-42.cmd.gate-signoff")
        gate["dependencies"].append({"issue_id": gate["id"], "depends_on_id": "external:other:ship", "type": "blocks"})
        task = next(r for r in rows if r["id"] == "hp-42.tools.review.1")
        task["dependencies"].append({"issue_id": task["id"], "depends_on_id": "external:other:ship", "type": "blocks"})
        result = build(rows)
        self.assertEqual(result["needs_you"], [])
        tools = next(b for b in result["blocked"] if b["bead"] == "hp-42.tools")
        self.assertEqual((tools["by"], tools["unknown"]), (["external:other:ship"], ["external:other:ship"]))
        self.assertIn("external:other:ship (not in this ledger)", ov.render(result))

    def test_marked_blocked_shows_with_an_open_sibling_prerequisite(self) -> None:
        rows = fixture() + [row("hp-42.tools.review.2", "task", "open", parent="hp-42.tools.review", title="Second finding")]
        task = next(r for r in rows if r["id"] == "hp-42.tools.review.1")
        task["status"] = "blocked"
        task["dependencies"].append({"issue_id": task["id"], "depends_on_id": "hp-42.tools.review.2", "type": "blocks"})
        whys = {(b["bead"], b["why"]) for b in build(rows)["blocked"]}
        self.assertIn(("hp-42.tools.review.1", "marked blocked"), whys)
        self.assertNotIn(("hp-62", "blocking dependency"), whys)

    def test_closed_beads_get_no_blocks_edge(self) -> None:
        rows = fixture()
        done = next(r for r in rows if r["id"] == "hp-42.render.implement.1")
        done["dependencies"].append({"issue_id": done["id"], "depends_on_id": "hp-42.mermaid.implement.1", "type": "blocks"})
        diagram = build(rows, closed=True, steps=True)["diagrams"][0]["mermaid"]
        ids = dict(re.findall(r'  (n\d+)\["([^<"]+)', diagram))
        closed = next(n for n, label in ids.items() if label.startswith("hp-42.render.implement.1 "))
        blocker = next(n for n, label in ids.items() if label.startswith("hp-42.mermaid.implement.1 "))
        self.assertIn("-. blocks .->", diagram)
        self.assertNotRegex(diagram, rf"{blocker} -\. blocks \.-> {closed}\b")


class ReviewPassFourTests(unittest.TestCase):
    """Regressions from code-reviewer pass 4 on PR #284."""

    def test_no_epic_output_keeps_the_repo_line(self) -> None:
        error = ov.NoCurrentEpic("No current epic.", [])
        self.assertEqual(ov.render_no_epic(error, "srobroek/harness-plugins").splitlines()[1], "srobroek/harness-plugins")

    def test_closed_features_in_a_big_scope_are_done_not_not_started(self) -> None:
        rows = fixture()
        for r in rows:
            if r["id"] == "hp-42.cmd" or r["id"].startswith("hp-42.cmd."):
                r["status"] = "closed"
        result = build(rows, scope="all", closed=True)
        group = next(g for g in result["feature_groups"] if g["epic"] == "hp-42")
        self.assertIn("hp-42.cmd", group["done"])
        self.assertNotIn("hp-42.cmd", group["inactive"])
        self.assertIn("1 done: hp-42.cmd", ov.render(result))

    def test_cards_list_closed_tasks_only_with_closed(self) -> None:
        cards = {c["id"]: c for g in build(scope="all", closed=True)["feature_groups"] for c in g["cards"]}
        self.assertIn("closed", [t["status"] for t in cards["hp-42.render"]["tasks"]])
        self.assertIn("**Tasks 1/3:**", ov.render(build()))


class DiagramTests(unittest.TestCase):
    def test_map_draws_hierarchy_and_dashed_blocking_edges(self) -> None:
        diagram = build()["diagrams"][0]["mermaid"]
        self.assertTrue(diagram.startswith("flowchart LR"))
        self.assertIn(" -. blocks .-> ", diagram)
        self.assertNotIn("implement · step", diagram)
        self.assertIn("implement ◐ 1/3 tasks", diagram)

    def test_steps_flag_draws_steps(self) -> None:
        self.assertIn("hp-42.render.implement", build(steps=True)["diagrams"][0]["mermaid"].split("classDef")[0])
        self.assertIn('hp-42.render.implement<br/>', build(steps=True)["diagrams"][0]["mermaid"])

    def test_over_the_cap_drops_tasks_then_splits_per_epic(self) -> None:
        rows = [row("e1", "epic"), row("e2", "epic")]
        for epic in ("e1", "e2"):
            for n in range(3):
                rows += feature(f"{epic}.f{n}", epic, f"F{n}")
                rows += [row(f"{epic}.f{n}.implement.{t}", parent=f"{epic}.f{n}.implement") for t in range(5)]
        result = build(rows, scope="all", max_nodes=10)
        self.assertEqual(len(result["diagrams"]), 1)
        self.assertEqual(result["diagrams"][0]["nodes"], 8)
        self.assertTrue(any("leaves out 30 tasks" in n for n in result["notes"]))
        split = build(rows, scope="all", max_nodes=5)
        self.assertEqual([d["epic"] for d in split["diagrams"]], ["e1", "e2"])
        self.assertTrue(all(d["nodes"] == 4 for d in split["diagrams"]))

    def test_hostile_titles_are_escaped(self) -> None:
        hostile = 'Break "it" <script>|`x`# [a](b) *bold* _under_ end'
        rows = [row("hp-1", "epic", title=hostile), row("hp-1.t", parent="hp-1", title=hostile)]
        result = build(rows, scope="all")
        diagram = result["diagrams"][0]["mermaid"]
        node_lines = [line for line in diagram.splitlines() if "[\"" in line]
        self.assertEqual(len(node_lines), 2)
        for line in node_lines:
            label = line.split('["', 1)[1].rsplit('"]', 1)[0]
            for bad in ('"', "<script>", "|", "`"):
                self.assertNotIn(bad, label)
        text = ov.render(result)
        self.assertNotIn("<script>", text)
        self.assertIn("&lt;script&gt;\\|", text)
        self.assertIn("\\_under\\_", text)

    def test_markdown_keeps_intraword_underscores(self) -> None:
        self.assertEqual(ov.md("beads_overview in_progress"), "beads_overview in_progress")

    def test_mermaid_text_escapes_hash_once(self) -> None:
        self.assertEqual(ov.mermaid_text('a#b "c"'), "a#35;b #quot;c#quot;")


class RenderTests(unittest.TestCase):
    def test_sections_appear_in_layout_order(self) -> None:
        text = ov.render(build(scope="all"))
        order = ["# Beads overview", "## Needs you", "## Agents at work", "## Blocked", "## Map", "## Features", "## Other open beads", "## Recently done"]
        positions = [text.index(heading) for heading in order]
        self.assertEqual(positions, sorted(positions))
        self.assertIn("design ✓ → implement ◐", text)
        self.assertIn("**41m", ov.render(build(rows=fixture_with_stale_lease())))

    def test_flat_list_renders_a_parent_column(self) -> None:
        text = ov.render(build(scope="all", types=["task"]))
        self.assertIn("## Matching beads", text)
        self.assertIn("| Bead | Type | Status | Parent |", text)
        self.assertNotIn("## Map", text)

    def test_no_current_epic_text(self) -> None:
        error = ov.NoCurrentEpic("No current epic: x.", [{"id": "hp-42", "title": "Ledger", "status": "open"}])
        self.assertIn("- hp-42 Ledger (open)", ov.render_no_epic(error))


def fixture_with_stale_lease() -> list[dict[str, Any]]:
    rows = fixture()
    for item in rows:
        if item["id"] == "hp-42.render.implement.2":
            item["lease_expires_at"], item["heartbeat_at"] = iso(-11), iso(-41)
    return rows


class GitTests(unittest.TestCase):
    def test_agent_branches_prefer_local(self) -> None:
        refs = ["refs/remotes/origin/pi/agent/hp-1", "refs/heads/pi/agent/hp-1", "refs/remotes/origin/opencode/agent/hp-2", "refs/heads/main", "refs/remotes/origin/HEAD"]
        self.assertEqual(ov.agent_branches(refs), {"hp-1": "pi/agent/hp-1", "hp-2": "opencode/agent/hp-2"})

    def test_branch_bead(self) -> None:
        self.assertEqual(ov.branch_bead("pi/agent/hp-42.render"), "hp-42.render")
        self.assertIsNone(ov.branch_bead("main"))
        self.assertIsNone(ov.branch_bead(None))

    def test_repo_name(self) -> None:
        self.assertEqual(ov.repo_name("https://github.com/srobroek/harness-plugins.git", "/x/wt"), "harness-plugins")
        self.assertEqual(ov.repo_name("git@host:group/proj.git", "/x"), "proj")
        self.assertEqual(ov.repo_name("", "/x/wt"), "wt")

    def test_parse_prs(self) -> None:
        gh = ov.parse_prs([{"headRefName": "pi/agent/hp-1", "number": 7, "url": "u", "isDraft": True}, {"number": "x"}], "gh")
        self.assertEqual(gh, {"pi/agent/hp-1": {"number": 7, "url": "u", "draft": True, "sigil": "#"}})
        glab = ov.parse_prs([{"source_branch": "b", "iid": 3, "web_url": "w"}], "glab")
        self.assertEqual(glab["b"]["sigil"], "!")
        self.assertEqual(ov.parse_prs({"not": "a list"}, "gh"), {})

    def test_pr_lookup_off_and_unneeded(self) -> None:
        self.assertEqual(ov.lookup_prs("https://github.com/a/b", {"x"}, False).note, "PR lookup off (--no-prs)")
        self.assertEqual(ov.lookup_prs("https://github.com/a/b", set(), True).prs, {})
        self.assertIn("neither GitHub nor GitLab", ov.lookup_prs("https://example.com/a", {"x"}, True).note)


class MainTests(unittest.TestCase):
    def run_main(self, argv: list[str], branch: str | None = None) -> tuple[int, str]:
        out = io.StringIO()
        with (
            mock.patch.object(ov, "load_export", return_value=fixture()),
            mock.patch.object(ov, "read_git", return_value=ov.GitView(branch=branch, repo="r")),
            mock.patch.dict("os.environ", {"BEADS_ACTOR": "", "BD_ACTOR": ""}),
            contextlib.redirect_stdout(out),
        ):
            code = ov.main(argv, now=NOW)
        return code, out.getvalue()

    def test_no_current_epic_exits_3(self) -> None:
        code, text = self.run_main(["--no-prs"], branch="main")
        self.assertEqual(code, 3)
        self.assertIn("no current epic", text)

    def test_actor_flag_and_json(self) -> None:
        code, text = self.run_main(["--actor", ACTOR, "--json", "--no-prs"])
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(text)["roots"], ["hp-42"])

    def test_env_actor(self) -> None:
        out = io.StringIO()
        with (
            mock.patch.object(ov, "load_export", return_value=fixture()),
            mock.patch.object(ov, "read_git", return_value=ov.GitView(repo="r")),
            mock.patch.dict("os.environ", {"BEADS_ACTOR": "", "BD_ACTOR": ACTOR}),
            contextlib.redirect_stdout(out),
        ):
            self.assertEqual(ov.main(["--no-prs"], now=NOW), 0)
        self.assertIn("# Beads overview · current: hp-42", out.getvalue())

    def test_read_error_exits_2(self) -> None:
        err = io.StringIO()
        with mock.patch.object(ov, "load_export", side_effect=RuntimeError("boom")), contextlib.redirect_stderr(err):
            self.assertEqual(ov.main(["all"], now=NOW), 2)
        self.assertIn("boom", err.getvalue())

    def test_cyclic_parent_links_exit_2_naming_the_ids(self) -> None:
        rows = [
            row("loop.a", "task", parent="loop.b", labels=["feature:design"]),
            row("loop.b", "task", parent="loop.a", labels=["feature:implement"]),
        ]
        err = io.StringIO()
        with (
            mock.patch.object(ov, "load_export", return_value=rows),
            mock.patch.object(ov, "read_git", return_value=ov.GitView(repo="r")),
            mock.patch.dict("os.environ", {"BEADS_ACTOR": "", "BD_ACTOR": ""}),
            contextlib.redirect_stdout(io.StringIO()),
            contextlib.redirect_stderr(err),
        ):
            self.assertEqual(ov.main(["all", "--no-prs"], now=NOW), 2)
        self.assertIn("malformed hierarchy", err.getvalue())
        self.assertIn("loop.a", err.getvalue())
        self.assertIn("loop.b", err.getvalue())

    def test_compact_is_one_line_json_without_the_map(self) -> None:
        code, text = self.run_main(["all", "--compact", "--no-prs"])
        self.assertEqual(code, 0)
        self.assertEqual(text.count("\n"), 1)
        data = json.loads(text)
        self.assertNotIn("diagrams", data)
        self.assertNotIn("graph TD", text)
        self.assertEqual(data["repo"], "r")
        _, full = self.run_main(["all", "--json", "--no-prs"])
        self.assertLess(len(text), len(full) / 2)

    def test_compact_no_current_epic_still_lists_epics(self) -> None:
        code, text = self.run_main(["--compact", "--no-prs"], branch="main")
        self.assertEqual(code, 3)
        self.assertIn("open_epics", json.loads(text))

    def test_map_overrides_compact(self) -> None:
        code, text = self.run_main(["all", "--compact", "--map", "--no-prs"])
        self.assertEqual(code, 0)
        self.assertIn("```mermaid", text)


class CompactTests(unittest.TestCase):
    def test_drops_empty_values_and_defaults(self) -> None:
        self.assertEqual(
            ov.compact({"a": None, "b": [], "c": {}, "d": False, "e": 0, "f": "x", "g": [{"h": None, "i": 1}]}),
            {"e": 0, "f": "x", "g": [{"i": 1}]},
        )

    def test_rows_keep_what_an_agent_acts_on(self) -> None:
        result = {
            "repo": "r",
            "agents": [{"actor": "pi/a", "bead": "b-1", "title": "T", "kind": "task", "step": None,
                        "freshness": {"source": "lease", "age": "7h", "stale": True, "text": "7h ago, lease expired"}, "branch": None, "pr": None}],
            "other": [{"bead": "b-2", "title": "U", "type": "task", "kind": "task", "status": "open", "until": None, "parent": None,
                       "assignee": None, "priority": 2, "updated": "3d", "stale": False, "labels": []}],
            "diagrams": [{"nodes": 3, "mermaid": "graph TD"}],
            "feature_groups": [{"epic": "e-1", "title": "E", "progress": [1, 3], "inactive": ["f-2"], "done": [], "cards": [
                {"id": "f-1", "title": "F", "state": "in_progress", "stale": False, "active": True, "current_step": "implement",
                 "steps": [{"step": "design", "state": "closed"}, {"step": "implement", "state": "in_progress"}],
                 "tasks": [{"bead": "t-1", "title": "Do", "status": "open"}], "tasks_done": 0, "tasks_total": 1,
                 "findings": [], "review_pass": None, "agent": None, "blocked_by": [], "unblocks": [], "gates": []}]}],
        }
        out = ov.compact_overview(result)
        self.assertEqual(out["agents"], [{"actor": "pi/a", "bead": "b-1", "title": "T", "age": "7h", "stale": True}])
        self.assertEqual(out["other"], [{"bead": "b-2", "title": "U", "type": "task", "status": "open", "priority": 2, "updated": "3d"}])
        self.assertNotIn("diagrams", out)
        card = out["feature_groups"][0]["cards"][0]
        self.assertEqual(card["step"], "implement 1/2")
        self.assertNotIn("steps", card)
        self.assertEqual(card["tasks"], [{"bead": "t-1", "title": "Do", "status": "open"}])
        self.assertEqual(out["feature_groups"][0]["progress"], [1, 3])

    def test_limit_caps_each_list_and_says_what_it_left_out(self) -> None:
        rows = [{"bead": f"b-{n}", "title": "T", "type": "task", "status": "open"} for n in range(5)]
        blocked = [{"bead": f"x-{n}", "title": "X", "why": "stale claim", "freshness": {"age": "3h", "stale": True, "text": "~3h ago"}} for n in range(3)]
        out = ov.compact_overview({"other": rows, "blocked": blocked}, limit=2)
        self.assertEqual([row["bead"] for row in out["other"]], ["b-0", "b-1"])
        self.assertEqual(out["more"], {"other": 3, "blocked": 1})
        self.assertEqual(out["blocked"][0], {"bead": "x-0", "title": "X", "why": "stale claim", "age": "3h", "stale": True})
        self.assertNotIn("more", ov.compact_overview({"other": rows}, limit=0))


if __name__ == "__main__":
    unittest.main()
