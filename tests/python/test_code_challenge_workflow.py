"""Behaviour tests for the code-challenge workflow, driven by a stub ctx."""

import ast
import asyncio
import builtins
import glob
import os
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


def load():
    # Run with only the sandbox's builtins, as Crew does, so a stray builtin fails here too.
    ns = {"__builtins__": {n: getattr(builtins, n) for n in SANDBOX_BUILTINS | {"__build_class__"}}}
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
        vs = [verdict(f"F{i}") for i in range(2, 11)] + [verdict("F1.1"), verdict("F1.2")]
        ctx = Ctx(args(), answers({"verdicts": vs}))
        out = run(ctx)
        self.assertEqual([label for label, _ in ctx.calls if label.startswith("refute")], ["refute:0"])
        self.assertEqual(out["refuted"], 11)
        self.assertFalse([g for g in out["gaps"] if g.startswith("refute")])


if __name__ == "__main__":
    unittest.main()
