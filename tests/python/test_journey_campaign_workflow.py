"""Behaviour tests for the journey-campaign workflow, driven by a stub ctx."""

import asyncio
import os
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
SRC = os.path.join(ROOT, "plugins", "journeys", "common", "workflows", "journey-campaign.pi.py")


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


def args(**over):
    a = {
        "pkg_root": "/pkg", "journeys_dir": "/j", "repo_dir": "/repo", "report_path": "/j/r.md",
        "lanes": [{"profile": "web", "journeys": ["j1"]}], "fix_loop": "dispatch-coder",
        "coder_md": "/coder.md", "land_branch": "integration", "max_iter": 3,
    }
    a.update(over)
    return a


FAILED = {"state": "fail", "steps": [{"id": "s1", "state": "fail"}], "findings": [{"id": "x"}]}
PASSED = {"state": "pass", "steps": [{"id": "s1", "state": "pass"}], "findings": []}
R1 = {"id": "R1", "affected": [{"journey": "j1", "steps": ["s1"]}]}


def dedupe(*regs):
    return {"regressions": list(regs), "product_questions": [], "environment_spike": False}


def run(ctx):
    return asyncio.run(load()(ctx))


class JourneyCampaignWorkflow(unittest.TestCase):
    def test_report_only_keeps_open_defects(self):
        ctx = Ctx(args(fix_loop="report-only"), {"validate": FAILED, "dedupe": dedupe(R1), "report": {}})
        out = run(ctx)
        self.assertEqual(out["per_journey"], {"j1": "fail"})
        self.assertEqual(out["findings"]["open"], ["R1"])

    def test_budget_exhaustion_keeps_unattempted_defects(self):
        r2 = {"id": "R2", "affected": [{"journey": "j1", "steps": ["s1"]}]}
        calls = {"n": 0}

        def dd(_label, _prompt):
            calls["n"] += 1
            return dedupe(R1) if calls["n"] == 1 else dedupe(R1, r2)

        ctx = Ctx(args(max_iter=1), {
            "validate": FAILED, "dedupe": dd,
            "fix": {"branch": "b", "gates": "pass"},
            "land": {"landed": ["R1"], "not_landed": [], "gates": "pass", "commit": "abc"},
            "revalidate": FAILED, "report": {},
        })
        out = run(ctx)
        self.assertIn("budget", out["hard_stop"])
        self.assertEqual(out["findings"]["open"], ["R2"])
        self.assertEqual([p["id"] for p in out["findings"]["parked"]], ["R1"])

    def test_failed_post_land_gates_credit_no_fix(self):
        ctx = Ctx(args(), {
            "validate": FAILED, "dedupe": dedupe(R1),
            "fix": {"branch": "b", "gates": "pass"},
            "land": {"landed": ["R1"], "not_landed": [], "gates": "fail"},
            "revalidate": PASSED, "report": {},
        })
        out = run(ctx)
        self.assertEqual(out["findings"]["fixed"], [])
        self.assertIn("post-land gates", out["hard_stop"])
        self.assertFalse(any(label.startswith("revalidate") for label, _ in ctx.calls))

    def test_land_prompt_names_the_branch_and_review_path(self):
        ctx = Ctx(args(), {
            "validate": FAILED, "dedupe": dedupe(R1),
            "fix": {"branch": "b", "gates": "pass"},
            "land": {"landed": ["R1"], "not_landed": [], "gates": "pass", "commit": "abc"},
            "revalidate": PASSED, "report": {},
        })
        out = run(ctx)
        land = next(p for label, p in ctx.calls if label.startswith("land"))
        self.assertIn("integration", land)
        self.assertIn("reviewed", land)
        self.assertNotIn("branch checked out in the repo", land)
        self.assertEqual([f["id"] for f in out["findings"]["fixed"]], ["R1"])

    def test_dispatch_coder_requires_land_branch(self):
        out = run(Ctx(args(land_branch=""), {}))
        self.assertIn("land_branch", out["error"])

    def test_missing_steps_is_not_fixed(self):
        for reg in ({"id": "R1", "journey": "j1"}, {"id": "R1", "journey": "j1", "steps": []},
                    {"id": "R1", "affected": [{"journey": "j1", "steps": []}]}):
            ctx = Ctx(args(), {
                "validate": FAILED, "dedupe": dedupe(reg),
                "fix": {"branch": "b", "gates": "pass"},
                "land": {"landed": ["R1"], "not_landed": [], "gates": "pass"},
                "revalidate": PASSED, "report": {},
            })
            out = run(ctx)
            self.assertEqual(out["findings"]["fixed"], [], reg)
            self.assertEqual([p["id"] for p in out["findings"]["parked"]], ["R1"], reg)

    def test_every_affected_journey_needs_passing_evidence(self):
        reg = {"id": "R1", "affected": [{"journey": "j1", "steps": ["s1"]}, {"journey": "j2", "steps": ["s1"]}]}

        def reval(label, _prompt):
            j = label.split(":", 2)[2]
            return PASSED if j == "j1" else {"state": "blocked", "steps": [], "findings": []}

        ctx = Ctx(args(lanes=[{"profile": "web", "journeys": ["j1", "j2"]}]), {
            "validate": FAILED, "dedupe": dedupe(reg),
            "fix": {"branch": "b", "gates": "pass"},
            "land": {"landed": ["R1"], "not_landed": [], "gates": "pass", "commit": "abc"},
            "revalidate": reval, "report": {},
        })
        out = run(ctx)
        self.assertEqual(out["findings"]["fixed"], [])
        self.assertEqual([p["id"] for p in out["findings"]["parked"]], ["R1"])


if __name__ == "__main__":
    unittest.main()
