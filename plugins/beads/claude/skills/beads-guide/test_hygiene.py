#!/usr/bin/env python3
"""Tests for the ledger hygiene pre-pass, merge and render steps."""

from __future__ import annotations

import datetime as dt
import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

MODULE_PATH = Path(__file__).with_name("hygiene.py")
SPEC = importlib.util.spec_from_file_location("beads_hygiene", MODULE_PATH)
assert SPEC and SPEC.loader
hygiene = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(hygiene)

EVAL_DIR = Path(__file__).resolve().parents[3] / "evals" / "beads-hygiene"
SEED = [json.loads(line) for line in (EVAL_DIR / "seed.jsonl").read_text(encoding="utf-8").splitlines() if line.strip()]
KEY = json.loads((EVAL_DIR / "answer-key.json").read_text(encoding="utf-8"))
NOW = dt.datetime(2026, 12, 1, tzinfo=dt.UTC)
NO_TOOLS = {"orphans": [], "cycles": [], "lint": {}, "exact": [], "similar": []}


def active_ids() -> list[str]:
    return [r["id"] for r in SEED if r["status"] in hygiene.ACTIVE_STATUSES]


def fids(result: dict, decided: bool) -> set[str]:
    return {c["fid"] for d in result["lenses"].values() for c in d["candidates"] if c["decided"] == decided}


class AnalyzeTests(unittest.TestCase):
    def run_default(self, tools: dict | None = None) -> dict:
        return hygiene.analyze(
            SEED,
            active_ids(),
            list(hygiene.LENSES),
            NOW,
            dict(hygiene.DEFAULT_THRESHOLDS),
            tools or NO_TOOLS,
            {"branch:feat/session-cache": False, "worktree:/nonexistent/wt": False},
            EVAL_DIR / "fixture",
            [],
        )

    def test_needs_judgment_set_matches_answer_key(self) -> None:
        self.assertEqual(fids(self.run_default(), False), set(KEY["scopes"]["default"]["judgment"]))

    def test_decided_set_without_bd_tools_is_the_graph_checks(self) -> None:
        tool_backed = {"metadata:lint-missing-sections:ev-noac", "duplicates:exact:ev-dup2"}
        self.assertEqual(fids(self.run_default(), True), set(KEY["scopes"]["default"]["decided"]) - tool_backed)

    def test_tool_outputs_add_their_findings(self) -> None:
        tools = {**NO_TOOLS, "lint": {"ev-noac": ["## Acceptance"]}, "exact": [{"target": "ev-dup1", "ids": ["ev-dup1", "ev-dup2"]}], "cycles": [["ev-bill.3", "ev-bill.4"]]}
        decided = fids(self.run_default(tools), True)
        self.assertTrue({"metadata:lint-missing-sections:ev-noac", "duplicates:exact:ev-dup2", "deps:cycle:ev-bill.3->ev-bill.4"} <= decided)

    def test_closed_slice_finds_closure_defects(self) -> None:
        closed = [r["id"] for r in SEED if r["status"] == "closed"]
        result = hygiene.analyze(SEED, closed, ["closure", "metadata"], NOW, dict(hygiene.DEFAULT_THRESHOLDS), NO_TOOLS, {}, EVAL_DIR, [])
        self.assertEqual(fids(result, True), set(KEY["scopes"]["closure-audit"]["decided"]))

    def test_context_is_one_hop_outside_the_slice(self) -> None:
        result = hygiene.analyze(SEED, ["ev-bill.4"], ["deps"], NOW, dict(hygiene.DEFAULT_THRESHOLDS), NO_TOOLS, {}, EVAL_DIR, [])
        self.assertEqual(result["context"], ["ev-bill", "ev-bill.3"])
        self.assertEqual([c["id"] for c in result["lenses"]["deps"]["candidates"]], ["ev-bill.4"])

    def test_thresholds_are_respected(self) -> None:
        result = hygiene.analyze(SEED, active_ids(), ["stale"], NOW, {"in_progress_days": 30, "blocked_days": 14, "open_days": 30}, NO_TOOLS, {}, EVAL_DIR, [])
        self.assertNotIn("stale:idle-in-progress:ev-idle", fids(result, False))

    def test_spec_lens_finds_design_sources(self) -> None:
        result = self.run_default()
        auth = next(c for c in result["lenses"]["spec"]["candidates"] if c["id"] == "ev-auth")
        self.assertEqual(auth["evidence"]["sources"], ["docs/design/auth.md"])


class ShardTests(unittest.TestCase):
    def test_small_lens_is_one_shard_and_large_lens_splits_by_epic(self) -> None:
        rows = [{"id": "e1", "issue_type": "epic", "status": "open", "title": "e1"}, {"id": "e2", "issue_type": "epic", "status": "open", "title": "e2"}]
        for epic in ("e1", "e2"):
            rows += [{"id": f"{epic}.{n}", "issue_type": "task", "status": "open", "title": "t", "dependencies": [{"issue_id": f"{epic}.{n}", "depends_on_id": epic, "type": "parent-child"}]} for n in range(30)]
        graph = hygiene.Graph(rows)
        judged = [{"fid": f"x:y:{r['id']}", "id": r["id"]} for r in rows if r["issue_type"] == "task"]
        self.assertEqual(len(hygiene.shard(judged[:10], graph)), 1)
        shards = hygiene.shard(judged, graph)
        self.assertEqual([len(s) for s in shards], [30, 30])
        self.assertTrue(all(len({f.split(":")[2].split(".")[0] for f in s}) == 1 for s in shards))


class FilterTests(unittest.TestCase):
    def test_list_args_pass_filters_through_and_split_types(self) -> None:
        calls = hygiene.list_args({"label": "a,b", "no_label": "skip", "type": "task,bug", "priority": "0-1", "under": "ev-auth", "depth": 1})
        self.assertEqual(len(calls), 2)
        first = calls[0]
        for flag in ("--label-any", "--exclude-label", "--priority-min", "--priority-max"):
            self.assertIn(flag, first)
        self.assertNotIn("--parent", first)
        self.assertEqual([c[-2:] for c in calls], [["--type", "task"], ["--type", "bug"]])
        self.assertEqual(calls[0][:-2], calls[1][:-2])
        self.assertIn("open,in_progress,blocked", first)

    def test_mine_also_lists_the_sessions_pre_upgrade_actor_on_this_host_only(self) -> None:
        calls = hygiene.list_args({"assignee": "pi/pace/root/me", "legacy_assignee": "pi/root/me", "type": "task"})
        self.assertEqual([c[c.index("--assignee") + 1] for c in calls], ["pi/pace/root/me", "pi/root/me"])
        self.assertEqual(hygiene.legacy_actor("pi/pace/root/me", "pace"), "pi/root/me")
        self.assertIsNone(hygiene.legacy_actor("pi/other/root/me", "pace"))
        with mock.patch.dict(os.environ, {"BEADS_NODE_ID": "pace"}):
            self.assertEqual(hygiene.actor_host(), "pace")

    def test_closed_within_replaces_the_status_filter(self) -> None:
        call = hygiene.list_args({"closed_within": 7, "closed_after": "2026-11-24"})[0]
        self.assertEqual(call[call.index("--status") + 1], "closed")
        self.assertIn("--closed-after", call)

    def test_under_without_depth_keeps_all_descendants(self) -> None:
        graph = hygiene.Graph(SEED)
        ids = [r["id"] for r in SEED]
        self.assertEqual(set(hygiene.narrow_under(ids, {"under": "ev-auth"}, graph)), {"ev-auth", "ev-auth.1", "ev-auth.2", "ev-auth.1.1", "ev-auth.1.2", "ev-auth.2.1", "ev-auth.2.2", "ev-lease", "ev-idle"})
        self.assertEqual(set(hygiene.narrow_under(ids, {"under": "ev-auth", "depth": 1}, graph)), {"ev-auth", "ev-auth.1", "ev-auth.2"})


class MergeRenderTests(unittest.TestCase):
    def candidates(self) -> dict:
        result = hygiene.analyze(SEED, active_ids(), list(hygiene.LENSES), NOW, dict(hygiene.DEFAULT_THRESHOLDS), NO_TOOLS, {}, EVAL_DIR, [])
        result["meta"] = {"run_id": "t", "filters": {}, "lenses": list(hygiene.LENSES), "warnings": []}
        result["index"] = hygiene.ledger_index(SEED)
        return result

    def reply(self, lens: str, *findings: dict) -> dict:
        return {"lens": lens, "shard": 0, "findings": list(findings)}

    def merge(self, *replies: dict) -> tuple[dict, dict]:
        proposal = hygiene.merge(self.candidates(), list(replies))
        return proposal, {f["fid"]: f for f in proposal["findings"]}

    def test_merge_keeps_decided_drops_rejected_and_lists_unjudged(self) -> None:
        proposal, by_fid = self.merge(
            self.reply("deps",
                {"fid": "deps:blocks-semantics:ev-auth.2.2->ev-auth.2.1", "verdict": "reject"},
                {"fid": "deps:blocks-semantics:ev-bill.4->ev-bill.3", "verdict": "confirm", "op": {"op": "dep-replace", "from": "ev-bill.4", "to": "ev-bill.3", "type": "related"}}),
            self.reply("closure", {"fid": "closure:merged-but-open:ev-merged", "verdict": "confirm"}),
            self.reply("metadata", {"fid": "metadata:no-agent-routing:ev-build", "verdict": "confirm", "op": {"op": "set-metadata", "id": "ev-build", "key": "execution_agent_type", "value": None}}),
            self.reply("hierarchy", {"lens": "x", "id": "ev-x", "check": "new", "op": {"op": "close", "id": "ev-x"}}, {"id": "ev-x", "check": "new"}),
        )
        self.assertNotIn("deps:blocks-semantics:ev-auth.2.2->ev-auth.2.1", by_fid)
        self.assertEqual(by_fid["deps:blocks-semantics:ev-bill.4->ev-bill.3"]["op"]["op"], "dep-replace")
        self.assertEqual(by_fid["closure:merged-but-open:ev-merged"]["op"]["op"], "close")
        self.assertIsNone(by_fid["metadata:no-agent-routing:ev-build"]["op"])
        self.assertIsNone(by_fid["hierarchy:new:ev-x#1"]["op"], "extra findings are report-only")
        self.assertEqual(by_fid["hierarchy:new:ev-x#2"]["lens"], "hierarchy", "an extra takes its reply's lens")
        self.assertIn("stale:idle-open:ev-ancient", proposal["unjudged"])
        self.assertIn("stale:lease-expired:ev-lease", by_fid)
        self.assertIn("| `stale:lease-expired:ev-lease` |", hygiene.report(self.candidates(), proposal))

    def test_merge_accepts_a_verdict_only_from_its_own_shard_and_only_once(self) -> None:
        proposal, _ = self.merge(
            self.reply("stale", {"fid": "closure:merged-but-open:ev-merged", "verdict": "confirm"}),
            self.reply("closure", {"fid": "closure:children-all-closed:ev-done", "verdict": "confirm"}, {"fid": "closure:children-all-closed:ev-done", "verdict": "reject"}),
        )
        self.assertIn("closure:merged-but-open:ev-merged", proposal["unjudged"])
        self.assertIn("closure:children-all-closed:ev-done", proposal["unjudged"])
        self.assertEqual(len(proposal["errors"]), 2)

    def test_merge_drops_a_fix_that_targets_another_bead_edge_or_container(self) -> None:
        _, by_fid = self.merge(
            self.reply("closure", {"fid": "closure:merged-but-open:ev-merged", "verdict": "confirm", "op": {"op": "close", "id": "ev-auth"}}),
            self.reply("deps", {"fid": "deps:blocks-semantics:ev-bill.4->ev-bill.3", "verdict": "confirm", "op": {"op": "dep-remove", "from": "ev-auth.2.2", "to": "ev-auth.2.1"}}),
            self.reply("hierarchy", {"fid": "hierarchy:no-parent:ev-loose", "verdict": "confirm", "op": {"op": "set-parent", "id": "ev-loose", "value": "ev-build"}}),
        )
        for fid in ("closure:merged-but-open:ev-merged", "deps:blocks-semantics:ev-bill.4->ev-bill.3", "hierarchy:no-parent:ev-loose"):
            self.assertIsNone(by_fid[fid]["op"], fid)
            self.assertIn("fix dropped", by_fid[fid]["note"])

    def test_two_blocks_edges_of_one_bead_get_their_own_fids(self) -> None:
        rows = [
            {"id": "a", "issue_type": "task", "status": "open", "title": "a", "dependencies": [{"issue_id": "a", "depends_on_id": "b", "type": "blocks"}, {"issue_id": "a", "depends_on_id": "c", "type": "blocks"}]},
            {"id": "b", "issue_type": "task", "status": "open", "title": "b"},
            {"id": "c", "issue_type": "task", "status": "open", "title": "c"},
        ]
        found = hygiene.check_deps(["a"], hygiene.Graph(rows), [])
        self.assertEqual(sorted(c["fid"] for c in found), ["deps:blocks-semantics:a->b", "deps:blocks-semantics:a->c"])

    def test_a_fix_on_a_context_bead_is_report_only(self) -> None:
        rows = [
            {"id": "p", "issue_type": "feature", "status": "open", "title": "p"},
            {"id": "a", "issue_type": "task", "status": "open", "title": "a", "dependencies": [{"issue_id": "a", "depends_on_id": "p", "type": "parent-child"}, {"issue_id": "a", "depends_on_id": "p", "type": "blocks"}]},
        ]
        found = hygiene.check_deps(["p"], hygiene.Graph(rows), [])
        self.assertEqual([(c["check"], c["proposed_op"]) for c in found], [("blocks-own-ancestor", None)], "the edge belongs to a, outside the slice")
        self.assertIsNotNone(hygiene.check_deps(["a"], hygiene.Graph(rows), [])[0]["proposed_op"])
        dup = hygiene.check_duplicates(["ev-dup1"], [{"target": "ev-dup1", "ids": ["ev-dup1", "ev-dup2"]}], [])
        self.assertIsNone(dup[0]["proposed_op"])

    def approved_proposal(self) -> tuple[dict, dict]:
        candidates = self.candidates()
        replies = [
            self.reply("closure", {"fid": "closure:merged-but-open:ev-merged", "verdict": "confirm", "op": {"op": "close", "id": "ev-merged", "reason": "merged in abc1234"}}),
            self.reply("metadata", {"fid": "metadata:no-agent-routing:ev-build", "verdict": "confirm", "op": {"op": "set-metadata", "id": "ev-build", "key": "execution_agent_type", "value": "operator"}}),
            self.reply("hierarchy", {"fid": "hierarchy:no-parent:ev-loose", "verdict": "confirm", "op": {"op": "set-parent", "id": "ev-loose", "value": "ev-auth.1"}},
                       {"fid": "hierarchy:placement:ev-bill.2", "verdict": "confirm", "op": {"op": "set-parent", "id": "ev-bill.2", "value": "ev-auth.2"}}),
            self.reply("deps", {"fid": "deps:blocks-semantics:ev-bill.4->ev-bill.3", "verdict": "confirm", "op": {"op": "dep-replace", "from": "ev-bill.4", "to": "ev-bill.3", "type": "related"}}),
        ]
        return candidates, hygiene.merge(candidates, replies)

    def test_render_splits_batch_from_single_commands_and_honours_approval(self) -> None:
        candidates, proposal = self.approved_proposal()
        out = hygiene.render(proposal, ["stale", "closure", "metadata", "deps"], ["stale:lease-expired:ev-lease"], candidates)
        self.assertEqual(out["rejected"], [])
        self.assertEqual(out["batch"], ['close ev-merged "merged in abc1234"', "dep remove ev-bill.4 ev-bill.3", "dep add ev-bill.4 ev-bill.3 related", 'update ev-blk status="open"'])
        self.assertEqual(out["commands"], [["bd", "update", "ev-build", "--set-metadata=execution_agent_type=operator"]])
        everything = hygiene.render(proposal, ["all"], [], {**candidates, "meta": {**candidates["meta"], "lenses": ["hierarchy"]}})
        self.assertEqual(set(everything["applied"]), {"hierarchy:no-parent:ev-loose", "hierarchy:placement:ev-bill.2"}, "all means the scanned lenses only")

    def test_render_checks_each_op_against_its_scan_candidate_again(self) -> None:
        candidates, proposal = self.approved_proposal()
        edited = [dict(f) for f in proposal["findings"]]
        for f in edited:
            if f["fid"] == "closure:merged-but-open:ev-merged":
                f["op"] = {"op": "add-label", "id": "ev-merged", "value": "x"}
        edited.append({"fid": "closure:forged:ev-auth", "lens": "closure", "op": {"op": "close", "id": "ev-auth"}})
        out = hygiene.render({"findings": edited}, ["closure"], [], candidates)
        self.assertEqual(out["applied"], [])
        self.assertEqual({r["fid"] for r in out["rejected"]}, {"closure:merged-but-open:ev-merged", "closure:forged:ev-auth"})

    def test_a_placement_fix_renders_and_a_changed_old_parent_stops_it(self) -> None:
        candidates, proposal = self.approved_proposal()
        fid = "hierarchy:placement:ev-bill.2"
        self.assertIn(fid, hygiene.render(proposal, ["hierarchy"], [], candidates)["applied"])
        self.assertEqual(hygiene.changed_since_scan(proposal, [fid], candidates["index"], SEED), [])
        moved = [{**r, "status": "closed"} if r["id"] == "ev-bill" else r for r in SEED]
        self.assertEqual(hygiene.changed_since_scan(proposal, [fid], candidates["index"], moved), [fid])

    def test_duplicate_closes_never_close_every_copy(self) -> None:
        members = ["ev-dup1", "ev-dup2", "ev-loose"]
        found = hygiene.check_duplicates(members, [], [{"a": "ev-dup1", "b": "ev-dup2"}, {"a": "ev-dup1", "b": "ev-loose"}, {"a": "ev-dup2", "b": "ev-loose"}])
        candidates = {"meta": {"lenses": ["duplicates"]}, "lenses": {"duplicates": {"candidates": found}}, "slice": members, "index": hygiene.ledger_index(SEED)}
        closes = {"duplicates:similar:ev-dup1<>ev-dup2": "ev-dup2", "duplicates:similar:ev-dup1<>ev-loose": "ev-dup1", "duplicates:similar:ev-dup2<>ev-loose": "ev-loose"}
        proposal = {"findings": [{"fid": fid, "lens": "duplicates", "op": {"op": "close", "id": bead}} for fid, bead in closes.items()]}
        out = hygiene.render(proposal, ["duplicates"], [], candidates)
        self.assertEqual(out["applied"], [])
        self.assertTrue(all("survivor" in r["reason"] for r in out["rejected"]))
        one = hygiene.render({"findings": proposal["findings"][:1]}, ["duplicates"], [], candidates)
        self.assertEqual(one["batch"], ['close ev-dup2 "ledger hygiene"'])
        survivor_closed = [{**r, "status": "closed"} if r["id"] == "ev-dup1" else r for r in SEED]
        self.assertEqual(hygiene.render({"findings": proposal["findings"][:1]}, ["duplicates"], [], candidates, survivor_closed)["applied"], [])

    def test_freshness_runs_before_conflicts_so_a_dropped_close_frees_nothing(self) -> None:
        members = ["ev-dup1", "ev-dup2"]
        found = hygiene.check_duplicates(members, [], [{"a": "ev-dup1", "b": "ev-dup2"}])
        candidates = {"meta": {"lenses": ["duplicates"]}, "lenses": {"duplicates": {"candidates": found}}, "slice": members, "index": hygiene.ledger_index(SEED)}
        proposal = {"findings": [{"fid": found[0]["fid"], "lens": "duplicates", "op": {"op": "close", "id": "ev-dup2"}}]}
        survivor_closed = [{**r, "status": "closed"} if r["id"] == "ev-dup1" else r for r in SEED]
        out = hygiene.render(proposal, ["duplicates"], [], candidates, survivor_closed)
        self.assertEqual(out["applied"], [])
        self.assertEqual(out["changed_since_scan"], [found[0]["fid"]])

    def test_render_takes_the_lens_from_the_candidate_and_refuses_a_reparent_into_a_closing_parent(self) -> None:
        candidates, proposal = self.approved_proposal()
        relabeled = [{**f, "lens": "hierarchy"} if f["fid"] == "closure:merged-but-open:ev-merged" else f for f in proposal["findings"]]
        self.assertNotIn("closure:merged-but-open:ev-merged", hygiene.render({"findings": relabeled}, ["hierarchy"], [], candidates)["applied"])
        closing_parent = [*proposal["findings"], {"fid": "closure:children-all-closed:ev-done", "lens": "closure", "op": {"op": "close", "id": "ev-done", "reason": "done"}}]
        for f in closing_parent:
            if f["fid"] == "hierarchy:no-parent:ev-loose":
                f["op"] = {"op": "set-parent", "id": "ev-loose", "value": "ev-done"}
        out = hygiene.render({"findings": closing_parent}, ["closure", "hierarchy"], [], candidates)
        self.assertIn("closure:children-all-closed:ev-done", out["applied"])
        self.assertIn("hierarchy:no-parent:ev-loose", {r["fid"] for r in out["rejected"]})

    def test_encode_writes_one_token_per_value_and_ends_options_before_text(self) -> None:
        self.assertEqual(hygiene.encode({"op": "update", "id": "x", "fields": {"status": "open", "assignee": ""}})[0], ['update x status="open" assignee=""'])
        self.assertEqual(hygiene.encode({"op": "comment", "id": "x", "value": "--flag-like"})[1], [["bd", "comments", "add", "x", "--", "--flag-like"]])

    def test_quote_escapes_what_bd_batch_unescapes(self) -> None:
        self.assertEqual(hygiene.quote('say "hi" a\\b'), '"say \\"hi\\" a\\\\b"')

    def test_parse_reply_takes_the_findings_object_out_of_fences_and_prose(self) -> None:
        reply = 'report:\n```json\n{"other": 1}\n```\n```\n{"lens": "stale", "findings": [{"fid": "a", "verdict": "confirm"}]}\n```'
        self.assertEqual(hygiene.parse_reply(reply)["findings"][0]["fid"], "a")
        self.assertIsNone(hygiene.parse_reply("no json here"))

    def test_encode_rejects_ops_that_could_smuggle_another_line_or_flag(self) -> None:
        bad = [
            {"op": "close", "id": "x", "reason": "done\nclose ev-auth"},
            {"op": "close", "id": "x\nclose ev-auth"},
            {"op": "dep-add", "from": "a", "to": "b", "type": "blocks\ndep remove c d"},
            {"op": "update", "id": "x", "fields": {"status": "done"}},
            {"op": "set-metadata", "id": "x", "key": "a=b", "value": "c"},
            {"op": "set-parent", "id": "-x", "value": "p"},
            {"op": "add-label", "id": "x", "value": "a b"},
        ]
        for op in bad:
            with self.subTest(op=op), self.assertRaises(ValueError):
                hygiene.encode(op)

    def test_changed_since_scan_catches_a_renewed_lease(self) -> None:
        proposal = {"findings": [{"fid": "a", "id": "x", "evidence": {}, "op": {"op": "update", "id": "x", "fields": {"status": "open"}}}]}
        scanned = [{"id": "x", "status": "in_progress", "lease_expires_at": "2026-12-01T10:00:00Z"}]
        index = hygiene.ledger_index(scanned)
        self.assertEqual(hygiene.changed_since_scan(proposal, ["a"], index, scanned), [])
        renewed = [{**scanned[0], "lease_expires_at": "2026-12-01T12:00:00Z"}]
        self.assertEqual(hygiene.changed_since_scan(proposal, ["a"], index, renewed), ["a"])

    def test_changed_since_scan_catches_a_child_change_that_leaves_the_target_alone(self) -> None:
        proposal = {"findings": [{"fid": "c", "id": "ev-done", "evidence": {}, "op": {"op": "close", "id": "ev-done", "reason": "all done"}}]}
        index = hygiene.ledger_index(SEED)
        self.assertEqual(hygiene.changed_since_scan(proposal, ["c"], index, SEED), [])
        reopened = [{**r, "status": "open"} if r["id"] == "ev-done.1" else r for r in SEED]
        self.assertEqual(hygiene.changed_since_scan(proposal, ["c"], index, reopened), ["c"])
        new_child = [*SEED, {"id": "ev-done.9", "issue_type": "task", "status": "open", "title": "n", "dependencies": [{"issue_id": "ev-done.9", "depends_on_id": "ev-done", "type": "parent-child"}]}]
        self.assertEqual(hygiene.changed_since_scan(proposal, ["c"], index, new_child), ["c"])

    def test_a_valid_verdict_cannot_carry_an_op_its_check_does_not_allow(self) -> None:
        _, by_fid = self.merge(
            self.reply("deps", {"fid": "deps:blocks-semantics:ev-bill.4->ev-bill.3", "verdict": "confirm", "op": {"op": "close", "id": "ev-bill.4"}}),
            self.reply("stale", {"fid": "stale:idle-blocked:ev-blk", "verdict": "confirm", "op": {"op": "close", "id": "ev-blk"}}, {"fid": "stale:idle-in-progress:ev-idle", "verdict": "confirm", "op": {"op": "update", "id": "ev-idle", "fields": {"assignee": "mallory"}}}),
            self.reply("metadata", {"fid": "metadata:no-agent-routing:ev-build", "verdict": "confirm", "op": {"op": "set-metadata", "id": "ev-build", "key": "merge_sha", "value": "x"}}),
        )
        for fid in ("deps:blocks-semantics:ev-bill.4->ev-bill.3", "stale:idle-blocked:ev-blk", "stale:idle-in-progress:ev-idle", "metadata:no-agent-routing:ev-build"):
            self.assertIsNone(by_fid[fid]["op"], fid)
        dep_add = {"fid": "deps:blocks-semantics:ev-bill.4->ev-bill.3", "verdict": "confirm", "op": {"op": "dep-add", "from": "ev-bill.4", "to": "ev-auth", "type": "blocks"}}
        self.assertIsNone(self.merge(self.reply("deps", dep_add))[1][dep_add["fid"]]["op"])

    def test_reparent_to_a_container_outside_a_narrow_slice_is_kept(self) -> None:
        result = hygiene.analyze(SEED, ["ev-loose"], ["hierarchy"], NOW, dict(hygiene.DEFAULT_THRESHOLDS), NO_TOOLS, {}, EVAL_DIR, [])
        result["index"] = hygiene.ledger_index(SEED)
        op = {"op": "set-parent", "id": "ev-loose", "value": "ev-auth.1"}
        proposal = hygiene.merge(result, [{"lens": "hierarchy", "shard": 0, "findings": [{"fid": "hierarchy:no-parent:ev-loose", "verdict": "confirm", "op": op}]}])
        self.assertEqual(proposal["findings"][0]["op"], op)

    def test_similar_pairs_get_their_own_fids_and_either_member_may_close(self) -> None:
        similar = [{"a": "ev-dup1", "b": "ev-dup2"}, {"a": "ev-dup1", "b": "ev-loose"}]
        found = hygiene.check_duplicates(["ev-dup1", "ev-dup2"], [], similar)
        self.assertEqual([c["fid"] for c in found], ["duplicates:similar:ev-dup1<>ev-dup2", "duplicates:similar:ev-dup1<>ev-loose"])
        close_b = {"op": "close", "id": "ev-dup2", "reason": "duplicate of ev-dup1"}
        self.assertIsNone(hygiene.op_problem(found[0], close_b, {"ev-dup1", "ev-dup2"}, {}))
        self.assertIsNotNone(hygiene.op_problem(found[1], {"op": "close", "id": "ev-loose"}, {"ev-dup1", "ev-dup2"}, {}), "ev-loose is outside the slice")

    def test_a_trailing_newline_never_passes_as_a_token(self) -> None:
        for op in ({"op": "close", "id": "x\n"}, {"op": "add-label", "id": "x", "value": "l\n"}, {"op": "set-metadata", "id": "x", "key": "k\n", "value": "v"}):
            self.assertFalse(hygiene.valid_op(op), op)

    def test_since_never_hands_an_option_to_git(self) -> None:
        with self.assertRaises(RuntimeError):
            hygiene.commit_time("--output=/tmp/x")


@unittest.skipUnless(shutil.which("bd") and shutil.which("git"), "bd and git are needed")
class LedgerIntegrationTests(unittest.TestCase):
    """Runs scan against a real scratch ledger; about 10 s for bd init and import."""

    @classmethod
    def setUpClass(cls) -> None:
        env = {k: v for k, v in os.environ.items() if k not in ("BEADS_DIR", "HARNESS_BEADS_PIN")}
        cls.env = env
        cls.repo = Path(subprocess.run([sys.executable, str(EVAL_DIR / "make_ledger.py")], capture_output=True, text=True, check=True, env=env).stdout.strip().splitlines()[-1])

    @classmethod
    def tearDownClass(cls) -> None:
        shutil.rmtree(cls.repo, ignore_errors=True)

    def scan(self, scope: str) -> dict:
        run_dir = Path(tempfile.mkdtemp()) / scope
        args = [str(MODULE_PATH), "scan", "--run-dir", str(run_dir), "--now", "2026-12-01T00:00:00Z", "--repo", str(self.repo), *KEY["scopes"][scope]["args"]]
        out = subprocess.run(["python3", *args], capture_output=True, text=True, cwd=self.repo, env=self.env, check=False)
        self.assertEqual(out.returncode, 0, out.stderr)
        result = json.loads((run_dir / "candidates.json").read_text(encoding="utf-8"))
        shutil.rmtree(run_dir.parent, ignore_errors=True)
        return result

    def scan_args(self, *extra: str) -> dict:
        run_dir = Path(tempfile.mkdtemp()) / "x"
        out = subprocess.run(["python3", str(MODULE_PATH), "scan", "--run-dir", str(run_dir), "--now", "2026-12-01T00:00:00Z", "--repo", str(self.repo), *extra], capture_output=True, text=True, cwd=self.repo, env=self.env, check=False)
        self.assertEqual(out.returncode, 0, out.stderr)
        result = json.loads((run_dir / "candidates.json").read_text(encoding="utf-8"))
        shutil.rmtree(run_dir.parent, ignore_errors=True)
        return result

    def test_filters_select_exact_slices_through_bd(self) -> None:
        cases = {
            ("--under", "ev-auth", "--depth", "1"): {"ev-auth", "ev-auth.1", "ev-auth.2"},
            ("--under", "ev-auth.2"): {"ev-auth.2", "ev-auth.2.1", "ev-auth.2.2", "ev-lease"},
            ("--type", "epic,feature", "--under", "ev-auth"): {"ev-auth", "ev-auth.1", "ev-auth.2"},
            ("--id", "ev-loose,ev-build"): {"ev-loose", "ev-build"},
        }
        for args, expected in cases.items():
            with self.subTest(args=args):
                self.assertEqual(set(self.scan_args("--lenses", "status", *args)["slice"]), expected)

    def test_scopes_match_the_answer_key(self) -> None:
        for scope, expected in KEY["scopes"].items():
            with self.subTest(scope=scope):
                result = self.scan(scope)
                self.assertTrue(result["meta"]["store"].endswith(".beads"), result["meta"]["store"])
                self.assertEqual(fids(result, True), set(expected["decided"]))
                self.assertEqual(fids(result, False), set(expected["judgment"]))


if __name__ == "__main__":
    unittest.main()
