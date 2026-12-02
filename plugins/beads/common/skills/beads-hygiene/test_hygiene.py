#!/usr/bin/env python3
"""Tests for the beads-hygiene pre-pass, merge and render steps."""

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
        self.assertTrue({"metadata:lint-missing-sections:ev-noac", "duplicates:exact:ev-dup2", "deps:cycle:ev-bill.3"} <= decided)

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
        for flag in ("--label-any", "--exclude-label", "--priority-min", "--priority-max", "--parent"):
            self.assertIn(flag, first)
        self.assertEqual(first[-2:], ["--type", "task"])
        self.assertIn("open,in_progress,blocked", first)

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
        return result

    def test_merge_keeps_decided_drops_rejected_and_lists_unjudged(self) -> None:
        findings = [
            {"fid": "deps:blocks-semantics:ev-auth.2.2", "verdict": "reject"},
            {"fid": "deps:blocks-semantics:ev-bill.4", "verdict": "confirm", "op": {"op": "dep-remove", "from": "ev-bill.4", "to": "ev-bill.3"}},
            {"fid": "closure:merged-but-open:ev-merged", "verdict": "confirm"},
            {"fid": "metadata:no-agent-routing:ev-build", "verdict": "confirm", "op": {"op": "set-metadata", "id": "ev-build", "key": "execution_agent_type", "value": None}},
            {"lens": "hierarchy", "id": "ev-x", "check": "new", "op": {"op": "drop-table"}},
            {"lens": "hierarchy", "id": "ev-x", "check": "new", "op": None},
        ]
        proposal = hygiene.merge(self.candidates(), findings)
        by_fid = {f["fid"]: f for f in proposal["findings"]}
        self.assertNotIn("deps:blocks-semantics:ev-auth.2.2", by_fid)
        self.assertEqual(by_fid["deps:blocks-semantics:ev-bill.4"]["op"]["op"], "dep-remove")
        self.assertEqual(by_fid["closure:merged-but-open:ev-merged"]["op"]["op"], "close")
        self.assertIsNone(by_fid["metadata:no-agent-routing:ev-build"]["op"])
        self.assertIsNone(by_fid["hierarchy:new:ev-x#1"]["op"])
        self.assertIn("hierarchy:new:ev-x#2", by_fid)
        self.assertIn("stale:idle-open:ev-ancient", proposal["unjudged"])
        self.assertIn("stale:lease-expired:ev-lease", by_fid)
        self.assertIn("| `stale:lease-expired:ev-lease` |", hygiene.report(self.candidates(), proposal))

    def test_render_splits_batch_from_single_commands_and_honours_approval(self) -> None:
        proposal = {"findings": [
            {"fid": "a", "lens": "stale", "op": {"op": "update", "id": "x", "fields": {"status": "open", "assignee": ""}}},
            {"fid": "b", "lens": "closure", "op": {"op": "close", "id": "y", "reason": "all children closed"}},
            {"fid": "c", "lens": "metadata", "op": {"op": "set-metadata", "id": "z", "key": "execution_agent_type", "value": "operator"}},
            {"fid": "d", "lens": "hierarchy", "op": {"op": "set-parent", "id": "w", "value": "p"}},
            {"fid": "e", "lens": "closure", "op": {"op": "close", "id": "v"}},
        ]}
        batch, commands, applied = hygiene.render(proposal, ["stale", "closure", "metadata"], ["e"])
        self.assertEqual(batch, ['update x status=open assignee=""', 'close y "all children closed"'])
        self.assertEqual(commands, [["bd", "update", "z", "--set-metadata", "execution_agent_type=operator"]])
        self.assertEqual(applied, ["a", "b", "c"])

    def test_parse_reply_takes_the_findings_object_out_of_fences_and_prose(self) -> None:
        reply = 'report:\n```json\n{"other": 1}\n```\n```\n{"lens": "stale", "findings": [{"fid": "a", "verdict": "confirm"}]}\n```'
        self.assertEqual(hygiene.parse_reply(reply)["findings"][0]["fid"], "a")
        self.assertIsNone(hygiene.parse_reply("no json here"))

    def test_render_refuses_values_bd_batch_cannot_carry(self) -> None:
        with self.assertRaises(ValueError):
            hygiene.render({"findings": [{"fid": "a", "lens": "closure", "op": {"op": "close", "id": "x", "reason": 'say "hi"'}}]}, ["all"], [])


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

    def test_scopes_match_the_answer_key(self) -> None:
        for scope, expected in KEY["scopes"].items():
            with self.subTest(scope=scope):
                result = self.scan(scope)
                self.assertTrue(result["meta"]["store"].endswith(".beads"), result["meta"]["store"])
                self.assertEqual(fids(result, True), set(expected["decided"]))
                if expected["judgment"]:
                    self.assertEqual(fids(result, False), set(expected["judgment"]))


if __name__ == "__main__":
    unittest.main()
