"""Behaviour tests for the code-challenge workflow, driven by a stub ctx."""

import ast
import asyncio
import builtins
import copy
import glob
import os
import random
import symtable
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
SRC = os.path.join(ROOT, "plugins", "code-challenge", "common", "workflows", "code-challenge.py")
SHIPPED = sorted(glob.glob(os.path.join(ROOT, "plugins", "code-challenge", "*", "workflows", "code-challenge.py")))

# Kiro Crew's workflow sandbox exposes only these builtins (kiro_crew/workflows/validate.py,
# SAFE_BUILTINS and SAFE_EXCEPTIONS, 0.14.2.6); any other builtin raises NameError at run time.
SANDBOX_BUILTINS = frozenset(
    "abs all any bool dict enumerate filter float frozenset int isinstance issubclass len list "
    "map max min range repr reversed round set sorted str sum tuple zip "
    "Exception BaseException ValueError TypeError KeyError IndexError RuntimeError StopIteration "
    "StopAsyncIteration ArithmeticError ZeroDivisionError AttributeError LookupError "
    "AssertionError NotImplementedError OverflowError RecursionError TimeoutError".split()
)


def free_builtins(path):
    """Builtin names a script uses that it does not define itself."""
    with open(path, encoding="utf-8") as fh:
        source = fh.read()
    defined = {
        n.id for n in ast.walk(ast.parse(source)) if isinstance(n, ast.Name) and isinstance(n.ctx, ast.Store)
    }
    defined |= {
        n.name for n in ast.walk(ast.parse(source)) if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))
    }
    used = set()

    def scan(table):
        for sym in table.get_symbols():
            if sym.is_global() or (table.get_type() == "module" and sym.is_referenced()):
                used.add(sym.get_name())
        for child in table.get_children():
            scan(child)

    scan(symtable.symtable(source, path, "exec"))
    return {n for n in used - defined if hasattr(builtins, n)}


def load_ns():
    # Run with only the sandbox's builtins, as Crew does, so a stray builtin fails here too.
    ns = {"__builtins__": {n: getattr(builtins, n) for n in SANDBOX_BUILTINS | {"__build_class__"}}}
    with open(SRC, encoding="utf-8") as fh:
        exec(compile(fh.read(), SRC, "exec"), ns)
    return ns


def load():
    return load_ns()["workflow"]


class Ctx:
    """Answers ctx.agent by label prefix; ctx.parallel turns a raised thunk into None."""

    def __init__(self, args, answers):
        self.args = args
        self.answers = answers
        self.calls = []

    def phase(self, _title):
        pass

    async def agent(self, prompt, label="", **_kw):
        self.calls.append((label, prompt))
        for prefix, value in self.answers.items():
            if label.startswith(prefix):
                return value(label, prompt) if callable(value) else value
        raise AssertionError(f"unexpected agent call {label}")

    async def parallel(self, thunks):
        out = []
        for t in thunks:
            try:
                out.append(await t())
            except Exception:
                out.append(None)
        return out

    async def pipeline(self, items, fn):
        return [await fn(i) for i in items]


MODELS = {"strong": "anthropic/opus", "cheap": "anthropic/haiku", "review": "openai/gpt"}


def args(**over):
    a = {
        "pkg_root": "/pkg", "repo_dir": "/repo", "run_dir": "/run", "run_id": "r1",
        "target": "src/", "depth": "standard", "lenses": ["scope"], "models": dict(MODELS),
    }
    a.update(over)
    return a


FINDINGS = [{"id": f"F{i}", "lens": "scope", "impact": "high"} for i in range(1, 11)]


def answers(refute):
    return {
        "scan": {"scan_json": "/run/scan.json"},
        "lens:": {"verdict": "ok", "findings": [], "references_read": ["lens-scope.md", "evidence.md"]},
        "merge": {"findings": FINDINGS},
        "refute:": refute,
        "write": {"files": ["/run/findings.json"]},
    }


def verdict(fid):
    return {"finding_id": fid, "verdict": "KEEP", "rationale": "cited"}


def part(fid, value="KEEP"):
    # A split part names its proposal; tests use the part id as the proposal text.
    return {"finding_id": fid, "verdict": value, "rationale": "cited", "proposal": f"proposal {fid}"}


def run(ctx):
    return asyncio.run(load()(ctx))


class CodeChallengeWorkflow(unittest.TestCase):
    def test_missing_pin_fails_before_scan(self):
        for key in ("strong", "cheap", "review"):
            models = dict(MODELS)
            del models[key]
            ctx = Ctx(args(models=models), answers({"verdicts": []}))
            with self.assertRaisesRegex(ValueError, key):
                run(ctx)
            self.assertEqual(ctx.calls, [])

    def test_absent_models_fails_before_scan(self):
        ctx = Ctx(args(models=None), answers({"verdicts": []}))
        with self.assertRaisesRegex(ValueError, "strong, cheap, review"):
            run(ctx)
        self.assertEqual(ctx.calls, [])

    def test_refuter_pinned_to_challenger_model_fails(self):
        models = dict(MODELS, review="anthropic/opus")
        ctx = Ctx(args(models=models), answers({"verdicts": []}))
        with self.assertRaisesRegex(ValueError, "differ"):
            run(ctx)
        self.assertEqual(ctx.calls, [])

    def test_partial_batch_retries_missing_and_records_gaps(self):
        def refute(label, _prompt):
            if label.endswith(":retry"):
                return {"verdicts": [verdict("F2")]}
            return {"verdicts": [verdict("F1"), verdict("X9")]}

        ctx = Ctx(args(), answers(refute))
        out = run(ctx)
        labels = [label for label, _ in ctx.calls if label.startswith("refute")]
        self.assertEqual(labels, ["refute:0", "refute:0:retry"])
        retry_prompt = [p for label, p in ctx.calls if label == "refute:0:retry"][0]
        self.assertNotIn("'F1'", retry_prompt)
        self.assertIn("'F10'", retry_prompt)
        self.assertEqual(out["refuted"], 2)
        missing = [g for g in out["gaps"] if "no verdict after one retry" in g]
        self.assertEqual(len(missing), 8)
        self.assertTrue(any("unknown id 'X9'" in g for g in out["gaps"]))

    def test_shipped_copies_use_only_sandbox_builtins(self):
        # Invariant: every shipped copy passes Crew's validator, which allows only sandbox builtins.
        self.assertEqual(len(SHIPPED), 4)
        for path in SHIPPED:
            self.assertEqual(free_builtins(path) - SANDBOX_BUILTINS, set(), path)

    def test_repeated_id_needs_its_own_verdict(self):
        # Invariant: one verdict answers exactly one finding; findings get unique ids once.
        dup = [{"id": "F1", "lens": "scope", "impact": "high"} for _ in range(2)]
        ctx = Ctx(args(), dict(answers({"verdicts": [verdict("F1")]}), merge={"findings": dup}))
        out = run(ctx)
        self.assertEqual(out["refuted"], 1)
        self.assertTrue(any("finding F2 has no verdict" in g for g in out["gaps"]))
        self.assertTrue(any("renumbered F2" in g for g in out["gaps"]))

    def test_missing_and_invalid_ids_are_numbered_for_every_step(self):
        # Invariant: research, refute and write all see the same schema-valid ids.
        found = [
            {"id": "F2", "lens": "scope", "impact": "high"},
            {"lens": "scope", "impact": "high"},
            {"id": "finding-9", "lens": "hand-rolled-library", "impact": "high"},
        ]
        a = dict(answers({"verdicts": [verdict("F2"), verdict("F1"), verdict("F3")]}))
        a.update(merge={"findings": found}, research={"finding_id": "finding-9", "candidates": []})
        ctx = Ctx(args(), a)
        out = run(ctx)
        self.assertEqual(out["refuted"], 3)
        self.assertFalse([g for g in out["gaps"] if g.startswith("refute")])
        labels = [label for label, _ in ctx.calls]
        self.assertIn("research:F3", labels)
        write = [p for label, p in ctx.calls if label == "write"][0]
        self.assertIn("'finding_id': 'F3'", write.split("Research:")[1].split("Verdicts:")[0])
        sent = write.split("Findings:")[1].split("Research:")[0]
        for fid in ("'F1'", "'F2'", "'F3'"):
            self.assertIn(fid, sent)
        self.assertNotIn("finding-", sent)

    def test_unknown_split_and_repeated_verdicts_do_not_count(self):
        # Invariant: only <id> or <id>.<n>, n >= 1, answers a finding, and each id once.
        one = [{"id": "F1", "lens": "scope", "impact": "high"}]
        for bad in ("F1.typo", "F1.", "F1.0", "F1.1.2", "F10"):
            ctx = Ctx(args(), dict(answers({"verdicts": [verdict(bad)]}), merge={"findings": one}))
            out = run(ctx)
            self.assertEqual(out["refuted"], 0, bad)
            self.assertTrue(any("finding F1 has no verdict" in g for g in out["gaps"]), bad)
        ctx = Ctx(args(), dict(answers({"verdicts": [verdict("F1"), verdict("F1")]}), merge={"findings": one}))
        out = run(ctx)
        self.assertEqual(out["refuted"], 1)
        self.assertTrue(any("repeated verdict" in g for g in out["gaps"]))

    def test_split_verdicts_cover_their_parent(self):
        vs = [verdict(f"F{i}") for i in range(2, 11)] + [part("F1.1"), part("F1.2")]
        ctx = Ctx(args(), answers({"verdicts": vs}))
        out = run(ctx)
        self.assertEqual([label for label, _ in ctx.calls if label.startswith("refute")], ["refute:0"])
        self.assertEqual(out["refuted"], 11)
        self.assertFalse([g for g in out["gaps"] if g.startswith("refute")])

    # I4: a finding leaves the open set only on an explicit KEEP, DOWNGRADE or DROP verdict.
    # UNSURE, a missing reply or a malformed reply keeps it open, after one retry.

    def one_finding(self, refute):
        one = [{"id": "F1", "lens": "scope", "impact": "high"}]
        ctx = Ctx(args(), dict(answers(refute), merge={"findings": one}))
        return ctx, run(ctx)

    def refute_labels(self, ctx):
        return [label for label, _ in ctx.calls if label.startswith("refute")]

    BAD_VERDICTS = [
        {"finding_id": "F1", "verdict": "UNSURE", "rationale": "not enough evidence"},
        {"finding_id": "F1", "verdict": "", "rationale": "cited"},
        {"finding_id": "F1", "verdict": None, "rationale": "cited"},
        {"finding_id": "F1", "rationale": "cited"},
        {"finding_id": "F1", "verdict": "KEEP", "rationale": ""},
        {"finding_id": "F1", "verdict": "KEEP"},
        "F1 KEEP",
    ]

    def test_invalid_verdict_on_both_attempts_keeps_finding_open(self):
        for bad in self.BAD_VERDICTS:
            ctx, out = self.one_finding({"verdicts": [bad]})
            self.assertEqual(self.refute_labels(ctx), ["refute:0", "refute:0:retry"], bad)
            self.assertEqual(out["refuted"], 0, bad)
            self.assertTrue(any("finding F1 has no verdict" in g for g in out["gaps"]), bad)
            self.assertTrue(any("rejected invalid verdict" in g for g in out["gaps"]), bad)

    def test_invalid_verdict_then_valid_retry_clears_finding(self):
        for bad in self.BAD_VERDICTS:
            def refute(label, _prompt, bad=bad):
                return {"verdicts": [verdict("F1")]} if label.endswith(":retry") else {"verdicts": [bad]}

            ctx, out = self.one_finding(refute)
            self.assertEqual(self.refute_labels(ctx), ["refute:0", "refute:0:retry"], bad)
            self.assertEqual(out["refuted"], 1, bad)
            self.assertFalse(any("has no verdict" in g for g in out["gaps"]), bad)

    def test_valid_verdict_then_invalid_retry_keeps_first_answer(self):
        # The retry carries only the open finding; a bad retry never undoes a valid answer.
        two = [{"id": f"F{i}", "lens": "scope", "impact": "high"} for i in (1, 2)]

        def refute(label, _prompt):
            if label.endswith(":retry"):
                return {"verdicts": [{"finding_id": "F2", "verdict": "UNSURE", "rationale": "x"}]}
            return {"verdicts": [verdict("F1"), {"finding_id": "F2", "verdict": "MAYBE", "rationale": "x"}]}

        ctx = Ctx(args(), dict(answers(refute), merge={"findings": two}))
        out = run(ctx)
        retry_prompt = [p for label, p in ctx.calls if label == "refute:0:retry"][0]
        self.assertNotIn("'F1'", retry_prompt)
        self.assertIn("'F2'", retry_prompt)
        self.assertEqual(out["refuted"], 1)
        self.assertTrue(any("finding F2 has no verdict" in g for g in out["gaps"]))
        self.assertFalse(any("finding F1 has no verdict" in g for g in out["gaps"]))

    def test_missing_reply_is_retried_and_keeps_finding_open(self):
        for reply in (None, {}, {"verdicts": []}, {"verdicts": "KEEP"}):
            ctx, out = self.one_finding(reply)
            self.assertEqual(self.refute_labels(ctx), ["refute:0", "refute:0:retry"], reply)
            self.assertEqual(out["refuted"], 0, reply)
            self.assertTrue(any("finding F1 has no verdict" in g for g in out["gaps"]), reply)

    def test_split_part_with_invalid_verdict_keeps_parent_open(self):
        def refute(label, _prompt):
            if label.endswith(":retry"):
                return {"verdicts": [part("F1.2")]}
            return {"verdicts": [part("F1.1"), part("F1.2", "UNSURE")]}

        ctx, out = self.one_finding(refute)
        self.assertEqual(self.refute_labels(ctx), ["refute:0", "refute:0:retry"])
        self.assertEqual(out["refuted"], 2)
        self.assertFalse(any("has no verdict" in g for g in out["gaps"]))

    def test_verdict_value_is_normalised_for_the_report(self):
        ctx, out = self.one_finding({"verdicts": [{"finding_id": "F1", "verdict": " drop ", "rationale": "c"}]})
        self.assertEqual(out["refuted"], 1)
        self.assertEqual(out["dropped"], 1)
        write = [p for label, p in ctx.calls if label == "write"][0]
        self.assertIn("'verdict': 'DROP'", write.split("Verdicts:")[1])

    # I5: every gap produced at any stage reaches the returned gap list.

    def test_lens_gaps_reach_returned_gaps(self):
        lens = {
            "verdict": "ok", "findings": [], "references_read": ["lens-scope.md", "evidence.md"],
            "gaps": ["One file could not be read"],
        }
        ctx = Ctx(args(), dict(answers({"verdicts": [verdict(f"F{i}") for i in range(1, 11)]}), **{"lens:": lens}))
        out = run(ctx)
        self.assertIn("lens scope: One file could not be read", out["gaps"])

    def test_gaps_from_every_stage_reach_returned_gaps(self):
        found = [{"id": "F1", "lens": "hand-rolled-library", "impact": "high"}]
        lens = {
            "verdict": "ok", "findings": found, "references_read": ["lens-scope.md", "evidence.md"],
            "gaps": ["lens-gap"],
        }
        a = {
            "scan": {"scan_json": "/run/scan.json", "gaps": ["scan-gap"]},
            "lens:": lens,
            "merge": {"findings": found, "gaps": ["merge-gap"]},
            "research": {"finding_id": "F1", "candidates": []},
            "refute:": {"verdicts": [verdict("F1")]},
            "write": {"files": ["/run/findings.json"]},
        }
        ctx = Ctx(args(), a)
        out = run(ctx)
        for g in ("scan-gap", "lens scope: lens-gap", "merge-gap"):
            self.assertIn(g, out["gaps"])
        write = [p for label, p in ctx.calls if label == "write"][0]
        self.assertIn(repr(out["gaps"]), write)

    def test_lens_retry_without_reply_keeps_first_reply(self):
        # A lens that answered once keeps its findings when the retry for unread references fails.
        first = {"verdict": "ok", "findings": [{"id": "F1", "lens": "scope"}], "references_read": []}

        def lens(label, _prompt):
            return None if label.endswith(":retry") else first

        ctx = Ctx(args(depth="quick"), dict(answers({"verdicts": []}), **{"lens:": lens}, merge=None))
        out = run(ctx)
        self.assertEqual(out["failed_lenses"], [])
        self.assertEqual(out["findings"], 1)
        self.assertTrue(any("references not read" in g for g in out["gaps"]))

    def test_short_parallel_result_is_a_gap_not_a_silent_drop(self):
        class ShortCtx(Ctx):
            async def parallel(self, thunks):
                for t in thunks:
                    await t()
                return []

        ctx = ShortCtx(args(), answers({"verdicts": [verdict(f"F{i}") for i in range(1, 11)]}))
        out = run(ctx)
        self.assertEqual(out["failed_lenses"], ["scope"])
        self.assertTrue(any("lens scope: no reply" in g for g in out["gaps"]))
        self.assertTrue(any("refute batch 0: failed" in g for g in out["gaps"]))


    # X79 round 5 regressions. I4: a retry asks for the exact open parts, and a whole-finding
    # verdict or an unrelated new part never closes them. I5: a lens retry keeps earlier gaps.

    def test_i4_whole_finding_verdict_on_retry_does_not_close_open_part(self):
        drop = {"finding_id": "F1", "verdict": "DROP", "rationale": "c"}
        ctx, out = self.one_finding(split_then_retry(drop))
        retry_prompt = [p for label, p in ctx.calls if label == "refute:0:retry"][0]
        self.assertIn("answer exactly these ids now: F1.2", retry_prompt)
        self.assertEqual(out["refuted"], 1)
        self.assertEqual(out["dropped"], 0)
        self.assertEqual([v["finding_id"] for v in sent_verdicts(ctx)], ["F1.1"])
        self.assertTrue(any("rejected verdict for 'F1'; it is split" in g for g in out["gaps"]))
        self.assertTrue(any("finding F1.2 has no verdict" in g for g in out["gaps"]))

    def test_i4_unrelated_new_part_on_retry_does_not_close_open_part(self):
        ctx, out = self.one_finding(split_then_retry(verdict("F1.3")))
        self.assertEqual(out["refuted"], 1)
        self.assertEqual([v["finding_id"] for v in sent_verdicts(ctx)], ["F1.1"])
        self.assertTrue(any("rejected new part 'F1.3'" in g for g in out["gaps"]))
        self.assertTrue(any("finding F1.2 has no verdict" in g for g in out["gaps"]))

    def test_i5_lens_retry_keeps_the_first_replys_gaps(self):
        def lens(label, _prompt):
            if label.endswith(":retry"):
                return {"verdict": "ok", "findings": [], "references_read": ["lens-scope.md", "evidence.md"], "gaps": []}
            return {
                "verdict": "ok", "findings": [], "references_read": ["lens-scope.md"],
                "gaps": ["Historical latency data unavailable"],
            }

        ctx = Ctx(args(), dict(answers({"verdicts": [verdict(f"F{i}") for i in range(1, 11)]}), **{"lens:": lens}))
        out = run(ctx)
        self.assertIn("lens scope: Historical latency data unavailable", out["gaps"])
        self.assertFalse(any("references not read" in g for g in out["gaps"]))

    # X88 round 6 regressions. I6: a split part is its proposal; every retry prompt names each
    # owed part with its proposal, and a verdict is recorded only on the part whose proposal it
    # repeats. I7: one verdict per leaf; conflicting verdicts in one reply leave the leaf open.

    def swapped_run(self, keep_proposal, unsure_proposal, retry):
        def refute(label, _prompt):
            if label.endswith(":retry"):
                return {"verdicts": [retry]}
            return {"verdicts": [
                dict(verdict("F1.1"), proposal=keep_proposal),
                {"finding_id": "F1.2", "verdict": "UNSURE", "rationale": f"unsure about {unsure_proposal}",
                 "proposal": unsure_proposal},
            ]}

        return self.one_finding(refute)

    def test_i6_swapped_split_proposals_get_different_retry_prompts(self):
        drop_index = {"finding_id": "F1.2", "verdict": "DROP", "rationale": "index is used",
                      "proposal": "Remove index"}
        ctx_a, out_a = self.swapped_run("Remove cache", "Remove index", drop_index)
        ctx_b, out_b = self.swapped_run("Remove index", "Remove cache", drop_index)
        retry_a = [p for label, p in ctx_a.calls if label == "refute:0:retry"][0]
        retry_b = [p for label, p in ctx_b.calls if label == "refute:0:retry"][0]
        self.assertNotEqual(retry_a, retry_b)
        self.assertIn("answer exactly these ids now: F1.2 (proposal 'Remove index')", retry_a)
        self.assertIn("answer exactly these ids now: F1.2 (proposal 'Remove cache')", retry_b)
        # Run A: the DROP names the part it was asked about and is recorded on it.
        self.assertEqual(out_a["refuted"], 2)
        self.assertEqual(
            sorted((v["finding_id"], v["proposal"], v["verdict"]) for v in sent_verdicts(ctx_a)),
            [("F1.1", "Remove cache", "KEEP"), ("F1.2", "Remove index", "DROP")],
        )
        # Run B: the same DROP is about the index, which F1.1 already kept; F1.2 (cache) stays open.
        self.assertEqual(out_b["refuted"], 1)
        self.assertEqual(out_b["dropped"], 0)
        self.assertEqual(
            [(v["finding_id"], v["proposal"]) for v in sent_verdicts(ctx_b)], [("F1.1", "Remove index")]
        )
        self.assertTrue(any("proposal 'Remove index' does not match" in g for g in out_b["gaps"]))
        self.assertTrue(any("finding F1.2 has no verdict" in g and "Remove cache" in g for g in out_b["gaps"]))

    def test_i6_split_without_distinct_proposals_is_not_a_split(self):
        for parts in (
            [verdict("F1.1"), verdict("F1.2")],
            [dict(verdict("F1.1"), proposal="Remove index"), verdict("F1.2")],
            [dict(verdict("F1.1"), proposal="Remove index"),
             {"finding_id": "F1.2", "verdict": "DROP", "rationale": "c", "proposal": " remove  INDEX"}],
        ):
            ctx, out = self.one_finding({"verdicts": parts})
            self.assertEqual(out["refuted"], 0, parts)
            self.assertEqual(sent_verdicts(ctx), [], parts)
            retry = [p for label, p in ctx.calls if label == "refute:0:retry"][0]
            self.assertIn("answer exactly these ids now: F1", retry, parts)
            self.assertNotIn("F1.1", retry.split("Findings:")[1], parts)
            self.assertTrue(any("finding F1 has no verdict" in g for g in out["gaps"]), parts)

    def test_i7_conflicting_verdicts_in_one_reply_leave_the_leaf_open(self):
        drop = {"finding_id": "F1", "verdict": "DROP", "rationale": "unused"}
        ctx, out = self.one_finding({"verdicts": [verdict("F1"), drop]})
        self.assertEqual(self.refute_labels(ctx), ["refute:0", "refute:0:retry"])
        self.assertEqual(out["refuted"], 0)
        self.assertTrue(any("conflicting verdicts for 'F1'" in g for g in out["gaps"]))
        self.assertTrue(any("finding F1 has no verdict" in g for g in out["gaps"]))

    def test_i7_conflicting_part_verdicts_do_not_split(self):
        keep = dict(verdict("F1.1"), proposal="Remove index")
        drop = {"finding_id": "F1.1", "verdict": "DROP", "rationale": "c", "proposal": "Remove index"}
        cache = dict(verdict("F1.2"), proposal="Remove cache")
        ctx, out = self.one_finding({"verdicts": [keep, drop, cache]})
        self.assertEqual(out["refuted"], 0)
        self.assertTrue(any("finding F1 has no verdict" in g for g in out["gaps"]))

    # X101 round 7 regression. I8: a split parent is closed only when every part stored at
    # split time has its own verdict; a split needs two or more distinct proposals.

    def test_i8_one_part_split_does_not_close_its_parent(self):
        cache = {"finding_id": "F1.1", "verdict": "DROP", "rationale": "unused", "proposal": "Remove cache"}
        ctx, out = self.one_finding({"verdicts": [cache]})
        self.assertEqual(self.refute_labels(ctx), ["refute:0", "refute:0:retry"])
        retry = [p for label, p in ctx.calls if label == "refute:0:retry"][0]
        self.assertIn("answer exactly these ids now: F1", retry)
        self.assertEqual(out["refuted"], 0)
        self.assertEqual(out["dropped"], 0)
        self.assertEqual(sent_verdicts(ctx), [])
        self.assertTrue(any("needs two or more distinct proposals" in g for g in out["gaps"]))
        self.assertTrue(any("finding F1 has no verdict" in g for g in out["gaps"]))

    def test_i8_two_part_split_control_closes_its_parent(self):
        cache = {"finding_id": "F1.1", "verdict": "DROP", "rationale": "unused", "proposal": "Remove cache"}
        index = {"finding_id": "F1.2", "verdict": "DROP", "rationale": "unused", "proposal": "Remove index"}
        ctx, out = self.one_finding({"verdicts": [cache, index]})
        self.assertEqual(self.refute_labels(ctx), ["refute:0"])
        self.assertEqual(out["refuted"], 2)
        self.assertEqual(out["dropped"], 2)
        self.assertFalse([g for g in out["gaps"] if g.startswith("refute")])

    def test_i8_one_part_split_then_full_split_on_retry_closes_parent(self):
        def refute(label, _prompt):
            if label.endswith(":retry"):
                return {"verdicts": [part("F1.1"), part("F1.2", "DROP")]}
            return {"verdicts": [part("F1.1")]}

        ctx, out = self.one_finding(refute)
        self.assertEqual(out["refuted"], 2)
        self.assertFalse(any("has no verdict" in g for g in out["gaps"]))


class CrewPiParity(unittest.TestCase):
    """The Crew workflow and the pi skill's own REFUTE step state one split rule, word for word."""

    SKILLS = sorted(glob.glob(os.path.join(ROOT, "plugins", "code-challenge", "*", "skills", "code-challenge", "SKILL*.md")))

    def test_split_rule_is_the_same_on_every_path(self):
        rule = load_ns()["SPLIT_RULE"]
        pi = [p for p in self.SKILLS if "/pi/" in p or p.endswith("SKILL.pi.md")]
        self.assertEqual(len(pi), 2)
        for path in self.SKILLS:
            with open(path, encoding="utf-8") as fh:
                text = fh.read()
            if "5. REFUTE (standard, deep)" in text:
                self.assertIn(rule, text, path)
        # The Crew path sends the same rule to the refuter.
        ctx = Ctx(args(), dict(answers({"verdicts": []}), merge={"findings": FINDINGS[:1]}))
        run(ctx)
        self.assertIn(rule, [p for label, p in ctx.calls if label == "refute:0"][0])

    def test_split_rule_outcomes_match_on_both_paths(self):
        # The pi lead splits before REFUTE, so each part is a finding of its own; the Crew
        # refuter splits inside REFUTE. Both must leave the same finding states.
        for replies, decided in (
            ([["cache"], []], set()),
            ([["cache", "index"], []], {"cache", "index"}),
            ([["cache"], ["cache", "index"]], {"cache", "index"}),
        ):
            crew = self.crew(replies)
            pi = self.pi(replies)
            closed_crew = crew == {"cache", "index"}
            closed_pi = pi == {"cache", "index"}
            self.assertEqual(closed_crew, closed_pi, replies)
            self.assertEqual(closed_crew, decided == {"cache", "index"}, replies)

    def crew(self, replies):
        ids = {"cache": "F1.1", "index": "F1.2"}

        def refute(label, _prompt):
            names = replies[1] if label.endswith(":retry") else replies[0]
            return {"verdicts": [{"finding_id": ids[n], "verdict": "DROP", "rationale": "c",
                                  "proposal": f"Remove {n}"} for n in names]}

        one = [{"id": "F1", "lens": "scope", "impact": "high"}]
        ctx = Ctx(args(), dict(answers(refute), merge={"findings": one}))
        run(ctx)
        return {v["proposal"].split()[-1] for v in sent_verdicts(ctx)}

    def pi(self, replies):
        # The pi lead's parts are findings: F1 (cache) and F2 (index), retried once.
        ids = {"cache": "F1", "index": "F2"}
        two = [{"id": "F1", "lens": "scope", "impact": "high"}, {"id": "F2", "lens": "scope", "impact": "high"}]

        def refute(label, _prompt):
            names = replies[1] if label.endswith(":retry") else replies[0]
            return {"verdicts": [{"finding_id": ids[n], "verdict": "DROP", "rationale": "c"} for n in names]}

        ctx = Ctx(args(), dict(answers(refute), merge={"findings": two}))
        run(ctx)
        back = {v: k for k, v in ids.items()}
        return {back[v["finding_id"]] for v in sent_verdicts(ctx)}


def split_then_retry(retry):
    def refute(label, _prompt):
        if label.endswith(":retry"):
            return {"verdicts": [retry]}
        return {"verdicts": [part("F1.1"), part("F1.2", "UNSURE")]}

    return refute


def as_items(reply):
    items = reply.get("verdicts") if isinstance(reply, dict) else None
    return items if isinstance(items, list) else []


def sent_verdicts(ctx):
    write = [p for label, p in ctx.calls if label == "write"][0]
    return ast.literal_eval(write.split("\nVerdicts: ")[1].split("\nGaps: ")[0])


class Properties(unittest.TestCase):
    """Invariants over random verdict, retry and split sequences (seeded, so a failure replays)."""

    CASES = 400
    PROPOSALS = ["Remove index", "Remove cache", "remove  INDEX", "Inline helper", "", 3]

    def random_item(self, rng, roots):
        if rng.random() < 0.05:
            return rng.choice(["F1 KEEP", None, 3])
        pool = roots + [f"{r}.{k}" for r in roots for k in (1, 2, 3)] + ["X9", "F1.0", "F1.1.2", "F99"]
        item = {"finding_id": rng.choice(pool)}
        if rng.random() < 0.95:
            item["verdict"] = rng.choice(["KEEP", "DOWNGRADE", "DROP", "drop", "UNSURE", "", None])
        if rng.random() < 0.9:
            item["rationale"] = rng.choice(["cited", "cited", ""])
        if rng.random() < 0.8:
            item["proposal"] = rng.choice(self.PROPOSALS)
        return item

    def random_reply(self, rng, roots):
        if rng.random() < 0.08:
            return rng.choice([None, {}, {"verdicts": "KEEP"}])
        return {"verdicts": [self.random_item(rng, roots) for _ in range(rng.randint(0, 6))]}

    def run_refute(self, roots, first, retry):
        found = [{"id": r, "lens": "scope", "impact": "high"} for r in roots]

        def refute(label, _prompt):
            return retry if label.endswith(":retry") else first

        ctx = Ctx(args(), dict(answers(refute), merge={"findings": found}))
        out = run(ctx)
        return out, sent_verdicts(ctx)

    def test_refute_invariants(self):
        rng = random.Random(417)
        for case in range(self.CASES):
            roots = [f"F{i}" for i in range(1, rng.randint(1, 4) + 1)]
            first, retry = self.random_reply(rng, roots), self.random_reply(rng, roots)
            out, vs = self.run_refute(roots, first, retry)
            base, base_vs = self.run_refute(roots, first, {"verdicts": []})
            msg = f"case {case}: first={first!r} retry={retry!r}"
            ids = [v["finding_id"] for v in vs]
            open_ids = [g.split("finding ")[1].split(" ")[0] for g in out["gaps"] if "has no verdict" in g]
            # One verdict per id, a valid one, and counts derived from them.
            self.assertEqual(len(ids), len(set(ids)), msg)
            self.assertTrue(all(v["verdict"] in ("KEEP", "DOWNGRADE", "DROP") for v in vs), msg)
            self.assertEqual(out["refuted"], len(vs), msg)
            self.assertEqual(out["dropped"], len([v for v in vs if v["verdict"] == "DROP"]), msg)
            self.assertFalse(set(ids) & set(open_ids), msg)
            for r in roots:
                parts = [i for i in ids + open_ids if i.startswith(r + ".")]
                # A split parent's state comes from its parts: it never carries its own verdict.
                if parts:
                    self.assertNotIn(r, ids, msg)
                    self.assertNotIn(r, open_ids, msg)
                else:
                    # Every unsplit finding ends decided or reported open, never silently lost.
                    self.assertEqual((r in ids) + (r in open_ids), 1, msg)
            # A retry only adds verdicts and gaps: nothing from the first reply is undone.
            self.assertTrue(all(v in vs for v in base_vs), msg)
            kept_gaps = [g for g in base["gaps"] if "has no verdict" not in g]
            self.assertTrue(all(g in out["gaps"] for g in kept_gaps), msg)

    def test_split_parts_keep_their_proposals_and_one_verdict(self):
        # I6: every retry prompt names each owed id, and each owed part with its own proposal;
        # a recorded part verdict carries that part's proposal, distinct within its parent.
        # I7: an open leaf whose items in one reply disagree is still open after that reply.
        ns = load_ns()
        key = ns["proposal_key"]
        rng = random.Random(88)
        for case in range(self.CASES):
            roots = [f"F{i}" for i in range(1, rng.randint(1, 3) + 1)]
            first, retry = self.random_reply(rng, roots), self.random_reply(rng, roots)
            msg = f"case {case}: first={first!r} retry={retry!r}"
            table = ns["new_table"]([{"id": r, "lens": "scope", "impact": "high"} for r in roots], {r: 0 for r in roots})
            before = set(ns["open_leaves"](table, 0))
            ns["record_reply"](table, first, 0, 0, [])
            items = [v for v in as_items(first) if isinstance(v, dict)]
            for fid in before:
                mine = [v for v in items if str(v.get("finding_id", "")) == fid]
                if len(set(ns["item_key"](v) for v in mine)) > 1:
                    self.assertIsNone(table[fid]["verdict"], msg)
            owed = ns["open_leaves"](table, 0)
            found = [{"id": r, "lens": "scope", "impact": "high"} for r in roots]

            def refute(label, _prompt):
                return retry if label.endswith(":retry") else first

            ctx = Ctx(args(), dict(answers(refute), merge={"findings": found}))
            run(ctx)
            prompts = [p for label, p in ctx.calls if label == "refute:0:retry"]
            if not owed:
                self.assertEqual(prompts, [], msg)
                continue
            line = prompts[0].split("answer exactly these ids now: ")[1]
            shown = prompts[0].split("Findings: ")[1]
            for fid in owed:
                rec = table[fid]
                if rec["parent"]:
                    self.assertIn(f"{fid} (proposal {rec['finding']['proposal']!r})", line, msg)
                    self.assertIn(repr(rec["finding"]["proposal"]), shown, msg)
                else:
                    self.assertIn(fid, line, msg)
            vs = sent_verdicts(ctx)
            for r in roots:
                parts = [v for v in vs if v.get("part_of") == r]
                self.assertEqual(len(parts), len(set(key(v["proposal"]) for v in parts)), msg)
                for v in parts:
                    self.assertTrue(key(v["proposal"]), msg)
                    if v["finding_id"] in table:
                        self.assertEqual(v["proposal"], table[v["finding_id"]]["finding"]["proposal"], msg)

    def test_every_gap_survives_lens_retries(self):
        rng = random.Random(84)
        for case in range(self.CASES):
            g0 = [f"g0-{i}" for i in range(rng.randint(0, 2))]
            g1 = [f"g1-{i}" for i in range(rng.randint(0, 2))]
            read0 = rng.choice([["lens-scope.md", "evidence.md"], ["lens-scope.md"], []])
            retry_reply = rng.choice([None, {"verdict": "ok", "findings": [], "references_read": ["lens-scope.md", "evidence.md"], "gaps": g1}])

            def lens(label, _prompt, read0=read0, g0=g0, retry_reply=retry_reply):
                if label.endswith(":retry"):
                    return retry_reply
                return {"verdict": "ok", "findings": [], "references_read": read0, "gaps": g0}

            a = dict(answers({"verdicts": [verdict(f"F{i}") for i in range(1, 11)]}), **{"lens:": lens})
            a.update(scan={"scan_json": "/run/scan.json", "gaps": ["scan-gap"]}, merge={"findings": FINDINGS, "gaps": ["merge-gap"]})
            ctx = Ctx(args(), a)
            out = run(ctx)
            msg = f"case {case}"
            expected = ["scan-gap", "merge-gap"] + [f"lens scope: {g}" for g in g0]
            if len(read0) < 2 and retry_reply:
                expected += [f"lens scope (retry): {g}" for g in g1]
            for g in expected:
                self.assertIn(g, out["gaps"], msg)
            write = [p for label, p in ctx.calls if label == "write"][0]
            self.assertIn(repr(out["gaps"]), write, msg)

    def test_i8_parent_closes_only_when_every_stored_part_has_a_verdict(self):
        # Random partial replies over a 1-4 proposal split: the parent is closed exactly when every
        # proposal stored at split time has a part with a verdict; an unanswered part is retried
        # once and then reported; a split of fewer than two proposals keeps no parts.
        ns = load_ns()
        rng = random.Random(111)
        names = ["Remove cache", "Remove index", "Inline helper", "Drop flag"]
        for case in range(self.CASES):
            props = names[: rng.randint(1, 4)]

            def reply(rng=rng, props=props):
                if rng.random() < 0.1:
                    return rng.choice([None, {}, {"verdicts": []}])
                picks = [i for i in range(len(props)) if rng.random() < 0.6]
                return {"verdicts": [
                    {"finding_id": f"F1.{i + 1}", "proposal": props[i], "rationale": "c",
                     "verdict": rng.choice(["KEEP", "DROP", "DOWNGRADE", "UNSURE"])}
                    for i in picks
                ]}

            first, retry = reply(), reply()
            msg = f"case {case}: first={first!r} retry={retry!r}"
            table = ns["new_table"]([{"id": "F1"}], {"F1": 0})
            gaps = []
            for attempt, r in enumerate((first, retry)):
                if attempt and not ns["open_leaves"](table, 0):
                    break
                ns["record_reply"](table, r, 0, attempt, gaps)
            rec = table["F1"]
            self.assertNotEqual(len(rec["children"]), 1, msg)
            self.assertEqual(len(rec["children"]), len(rec["proposals"]), msg)
            self.assertIsNone(rec["verdict"], msg)
            decided = [c for c in rec["children"] if table[c]["verdict"] is not None]
            closed = ns["state"](table, "F1") != "open"
            self.assertEqual(closed, bool(rec["children"]) and len(decided) == len(rec["children"]), msg)
            out = ns["summarize"](table, gaps)
            if not closed:
                owed = [c for c in rec["children"] if c not in decided] if rec["children"] else ["F1"]
                for fid in owed:
                    self.assertIn(fid, out["unrefuted"], msg)
                    self.assertTrue(any(f"finding {fid} has no verdict" in g for g in out["gaps"]), msg)

    def test_summarize_is_pure(self):
        ns = load_ns()
        rng = random.Random(5)
        for _ in range(self.CASES):
            roots = [f"F{i}" for i in range(1, rng.randint(1, 4) + 1)]
            table = ns["new_table"]([{"id": r} for r in roots], {r: 0 for r in roots})
            gaps = ["g"]
            for attempt in range(2):
                ns["record_reply"](table, self.random_reply(rng, roots), 0, attempt, gaps)
            before = (copy.deepcopy(table), list(gaps))
            first = ns["summarize"](table, gaps)
            self.assertEqual(ns["summarize"](table, gaps), first)
            self.assertEqual((table, gaps), before)
            self.assertEqual(first["gaps"][: len(gaps)], gaps)


if __name__ == "__main__":
    unittest.main()
