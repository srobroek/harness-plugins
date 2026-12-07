"""Behaviour tests for the code-challenge workflow, driven by a stub ctx."""

import asyncio
import os
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
SRC = os.path.join(ROOT, "plugins", "code-challenge", "common", "workflows", "code-challenge.py")


def load():
    ns = {}
    with open(SRC, encoding="utf-8") as fh:
        exec(compile(fh.read(), SRC, "exec"), ns)
    return ns["workflow"]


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

    def test_split_verdicts_cover_their_parent(self):
        vs = [verdict(f"F{i}") for i in range(2, 11)] + [verdict("F1.1"), verdict("F1.2")]
        ctx = Ctx(args(), answers({"verdicts": vs}))
        out = run(ctx)
        self.assertEqual([label for label, _ in ctx.calls if label.startswith("refute")], ["refute:0"])
        self.assertEqual(out["refuted"], 11)
        self.assertFalse([g for g in out["gaps"] if g.startswith("refute")])


if __name__ == "__main__":
    unittest.main()
