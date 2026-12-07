"""Behaviour tests for the journey-campaign workflow, driven by a stub ctx."""

import ast
import asyncio
import builtins
import glob
import json
import os
import random
import subprocess
import symtable
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import journey_campaign_scenario as scenario  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
SRC = os.environ.get("JOURNEY_CAMPAIGN_SRC") or os.path.join(
    ROOT, "plugins", "journeys", "common", "workflows", "journey-campaign.pi.py")
SHIPPED = sorted(glob.glob(os.path.join(ROOT, "plugins", "journeys", "*", "workflows", "journey-campaign*.py")))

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
    tree = ast.parse(source)
    defined = {n.id for n in ast.walk(tree) if isinstance(n, ast.Name) and isinstance(n.ctx, ast.Store)}
    defined |= {n.name for n in ast.walk(tree) if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))}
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
    ns: dict = {"__builtins__": {n: getattr(builtins, n) for n in SANDBOX_BUILTINS | {"__build_class__"}}}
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
SHA_A = "a" * 40
SHA_B = "b" * 40
FAILED["commit"] = SHA_A
PASSED = {"state": "pass", "commit": SHA_A, "steps": [{"id": "s1", "state": "pass"}], "findings": []}
LANDED = {"landed": ["R1"], "not_landed": [], "gates": "pass", "commit": SHA_A}
FIXED = {"branch": "b", "gates": "pass", "commit": "c" * 40}
R1 = {"id": "R1", "affected": [{"journey": "j1", "steps": ["s1"]}]}


def dedupe(*regs):
    return {"regressions": list(regs), "product_questions": [], "environment_spike": False}


def once(*regs):
    """Dedupe that returns regs on its first call and nothing after, as a fix that held would."""
    calls = []

    def dd(_label, _prompt):
        calls.append(1)
        return dedupe(*regs) if len(calls) == 1 else dedupe()
    return dd


def run(ctx):
    return asyncio.run(load()(ctx))


def load_from(path):
    ns: dict = {"__builtins__": {n: getattr(builtins, n) for n in SANDBOX_BUILTINS | {"__build_class__"}}}
    with open(path, encoding="utf-8") as fh:
        exec(compile(fh.read(), path, "exec"), ns)
    return ns["workflow"]


class ScenarioCtx(Ctx):
    """A stub ctx that answers from a data-only scenario, as the Crew driver does."""

    def __init__(self, sc):
        super().__init__(sc["args"], {})
        self.sc = sc

    async def agent(self, prompt, label="", **_kw):
        self.calls.append((label, prompt))
        try:
            return scenario.answer(self.sc, label)
        except (RuntimeError, TimeoutError):
            # Crew's ctx.agent turns a raising or timed-out agent into None; so does this stub.
            return None


def real_report(reply):
    # A report counts as written when the agent named its path and the full SHA it was committed in.
    return (isinstance(reply, dict) and bool(reply.get("path")) and isinstance(reply.get("commit"), str)
            and len(reply["commit"]) in (40, 64) and all(c in "0123456789abcdef" for c in reply["commit"]))


def run_scenario(sc):
    return run(ScenarioCtx(sc))


def crew_python():
    py = os.environ.get("KIROCREW_PYTHON")
    if py:
        return py
    found = sorted(glob.glob(os.path.expanduser(
        "~/.local/state/kirocrew-internal/runtime/*/bin/python3.12")))
    return found[-1] if found else None


def run_crew(py, path, sc):
    driver = os.path.join(os.path.dirname(os.path.abspath(__file__)), "crew_workflow_driver.py")
    proc = subprocess.run([py, driver], input=json.dumps({"src": path, "scenario": sc}),
                          capture_output=True, text=True, timeout=120, check=False)
    if proc.returncode != 0:
        raise AssertionError(f"crew driver failed: {proc.stderr[-2000:]}")
    return json.loads(proc.stdout)


class JourneyCampaignWorkflow(unittest.TestCase):
    def test_report_only_keeps_open_defects(self):
        ctx = Ctx(args(fix_loop="report-only"), {"validate": FAILED, "dedupe": dedupe(R1), "report": scenario.REPORT})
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
            "fix": FIXED,
            "land": LANDED,
            "revalidate": FAILED, "report": scenario.REPORT,
        })
        out = run(ctx)
        self.assertIn("budget", out["hard_stop"])
        # A parked defect is not fixed, so it stays open (invariant 7).
        self.assertEqual(out["findings"]["open"], ["R1", "R2"])
        self.assertEqual([p["id"] for p in out["findings"]["parked"]], ["R1"])

    def test_failed_post_land_gates_credit_no_fix(self):
        ctx = Ctx(args(), {
            "validate": FAILED, "dedupe": dedupe(R1),
            "fix": FIXED,
            "land": {"landed": ["R1"], "not_landed": [], "gates": "fail"},
            "revalidate": PASSED, "report": scenario.REPORT,
        })
        out = run(ctx)
        self.assertEqual(out["findings"]["fixed"], [])
        self.assertIn("post-land gates", out["hard_stop"])
        self.assertFalse(any(label.startswith("revalidate") for label, _ in ctx.calls))

    def test_land_prompt_names_the_branch_and_review_path(self):
        ctx = Ctx(args(), {
            "validate": FAILED, "dedupe": once(R1),
            "fix": FIXED,
            "land": LANDED,
            "revalidate": PASSED, "report": scenario.REPORT,
        })
        out = run(ctx)
        land = next(p for label, p in ctx.calls if label.startswith("land"))
        self.assertIn("integration", land)
        self.assertIn("reviewed", land)
        self.assertNotIn("branch checked out in the repo", land)
        self.assertEqual([f["id"] for f in out["findings"]["fixed"]], ["R1"])
        self.assertEqual(out["findings"]["fixed"][0]["commit"], SHA_A)

    def test_dispatch_coder_requires_land_branch(self):
        out = run(Ctx(args(land_branch=""), {}))
        self.assertIn("land_branch", out["error"])

    def test_missing_steps_is_not_fixed(self):
        for reg in ({"id": "R1", "journey": "j1"}, {"id": "R1", "journey": "j1", "steps": []},
                    {"id": "R1", "affected": [{"journey": "j1", "steps": []}]}):
            ctx = Ctx(args(), {
                "validate": FAILED, "dedupe": dedupe(reg),
                "fix": FIXED,
                "land": {"landed": ["R1"], "not_landed": [], "gates": "pass", "commit": SHA_A},
                "revalidate": PASSED, "report": scenario.REPORT,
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
            "fix": FIXED,
            "land": LANDED,
            "revalidate": reval, "report": scenario.REPORT,
        })
        out = run(ctx)
        self.assertEqual(out["findings"]["fixed"], [])
        self.assertEqual([p["id"] for p in out["findings"]["parked"]], ["R1"])

    # Invariant 1: a result counts only for the exact build it ran against.

    def test_pass_on_another_build_is_not_credited(self):
        ctx = Ctx(args(), {
            "validate": FAILED, "dedupe": dedupe(R1), "fix": FIXED, "land": LANDED,
            "revalidate": {**PASSED, "commit": SHA_B}, "report": scenario.REPORT,
        })
        out = run(ctx)
        self.assertEqual(out["findings"]["fixed"], [])
        self.assertEqual([p["id"] for p in out["findings"]["parked"]], ["R1"])
        self.assertNotEqual(out["per_journey"]["j1"], "pass")

    def test_pass_without_a_build_is_not_credited(self):
        no_commit = {k: v for k, v in PASSED.items() if k != "commit"}
        ctx = Ctx(args(), {
            "validate": FAILED, "dedupe": dedupe(R1), "fix": FIXED, "land": LANDED,
            "revalidate": no_commit, "report": scenario.REPORT,
        })
        self.assertEqual(run(ctx)["findings"]["fixed"], [])

    def test_land_without_an_immutable_sha_credits_nothing(self):
        for commit in (None, "", "integration", "abc", "g" * 40):
            land = {**LANDED, "commit": commit} if commit is not None else {
                k: v for k, v in LANDED.items() if k != "commit"}
            ctx = Ctx(args(), {
                "validate": FAILED, "dedupe": dedupe(R1), "fix": FIXED, "land": land,
                "revalidate": PASSED, "report": scenario.REPORT,
            })
            out = run(ctx)
            self.assertEqual(out["findings"]["fixed"], [], commit)
            self.assertEqual([p["id"] for p in out["findings"]["parked"]], ["R1"], commit)
            self.assertFalse(any(label.startswith("revalidate") for label, _ in ctx.calls), commit)

    def test_fix_without_its_commit_does_not_land(self):
        ctx = Ctx(args(), {
            "validate": FAILED, "dedupe": dedupe(R1),
            "fix": {"branch": "b", "gates": "pass"}, "land": LANDED,
            "revalidate": PASSED, "report": scenario.REPORT,
        })
        out = run(ctx)
        self.assertEqual(out["findings"]["fixed"], [])
        self.assertFalse(any(label.startswith("land") for label, _ in ctx.calls))

    def test_revalidate_prompt_pins_the_landed_sha(self):
        ctx = Ctx(args(), {
            "validate": FAILED, "dedupe": dedupe(R1), "fix": FIXED, "land": LANDED,
            "revalidate": PASSED, "report": scenario.REPORT,
        })
        run(ctx)
        reval = next(p for label, p in ctx.calls if label.startswith("revalidate"))
        self.assertIn(SHA_A, reval)

    # Invariant 2: no finding from any lane is lost before the report.

    def two_lanes(self):
        return args(lanes=[{"profile": "web", "journeys": ["j1"]}, {"profile": "cli", "journeys": ["j2"]}])

    def test_blocked_lane_keeps_findings_from_working_lanes(self):
        blocked = {"state": "blocked", "steps": [], "findings": []}

        def val(label, _prompt):
            return FAILED if label.endswith(":j1") else blocked

        ctx = Ctx(self.two_lanes(), {"validate": val, "dedupe": dedupe(R1), "report": scenario.REPORT})
        out = run(ctx)
        self.assertIn("environment", out["hard_stop"])
        self.assertTrue(any(label.startswith("dedupe") for label, _ in ctx.calls))
        self.assertFalse(any(label.startswith("fix") for label, _ in ctx.calls))
        self.assertEqual(out["findings"]["open"], ["R1"])
        self.assertEqual([f["id"] for f in out["findings"]["raw"]], ["x"])
        report = next(p for label, p in ctx.calls if label == "report")
        self.assertIn("'x'", report)

    def test_blocked_revalidation_lane_keeps_new_findings(self):
        r2 = {"id": "R2", "affected": [{"journey": "j1", "steps": ["s2"]}]}
        blocked = {"state": "blocked", "steps": [], "findings": []}
        reg = {"id": "R1", "affected": [{"journey": "j1", "steps": ["s1"]}, {"journey": "j2", "steps": ["s1"]}]}
        new = {**PASSED, "state": "fail", "steps": [{"id": "s1", "state": "pass"}, {"id": "s2", "state": "fail"}],
               "findings": [{"id": "y"}]}
        calls = {"n": 0}

        def dd(_label, _prompt):
            calls["n"] += 1
            return dedupe(reg) if calls["n"] == 1 else dedupe(reg, r2)

        def reval(label, _prompt):
            return new if label.endswith(":j1") else blocked

        ctx = Ctx(self.two_lanes(), {
            "validate": FAILED, "dedupe": dd, "fix": FIXED, "land": LANDED,
            "revalidate": reval, "report": scenario.REPORT,
        })
        out = run(ctx)
        self.assertIn("environment", out["hard_stop"])
        self.assertEqual(calls["n"], 2)
        # R1's recheck was blocked in lane j2: not fixed, so open with a gap (invariant 7).
        self.assertEqual(out["findings"]["open"], ["R1", "R2"])
        self.assertIn("R1", [g["id"] for g in out["findings"]["gaps"]])
        self.assertIn("y", [f["id"] for f in out["findings"]["raw"]])
        self.assertEqual(sum(1 for label, _ in ctx.calls if label.startswith("fix")), 1)

    def test_failed_dedupe_keeps_raw_findings(self):
        ctx = Ctx(args(), {"validate": FAILED, "dedupe": None, "report": scenario.REPORT})
        out = run(ctx)
        self.assertEqual(out["hard_stop"], "dedupe failed")
        self.assertEqual([f["id"] for f in out["findings"]["raw"]], ["x"])
        report = next(p for label, p in ctx.calls if label == "report")
        self.assertIn("'x'", report)

    # Invariant 3: only findings bound to the current build SHA can trigger an action.

    def acted(self, ctx):
        return [label for label, _ in ctx.calls if label.startswith(("fix", "land", "revalidate"))]

    def test_finding_seen_only_on_another_build_after_land_triggers_nothing(self):
        r2 = {"id": "R2", "affected": [{"journey": "j1", "steps": ["s2"]}]}
        calls = {"n": 0}

        def dd(_label, _prompt):
            calls["n"] += 1
            return dedupe(R1) if calls["n"] == 1 else dedupe(R1, r2)

        on_b = {**FAILED, "commit": SHA_B, "steps": [{"id": "s2", "state": "fail"}], "findings": [{"id": "y"}]}
        ctx = Ctx(args(), {
            "validate": FAILED, "dedupe": dd, "fix": FIXED, "land": LANDED,
            "revalidate": on_b, "report": scenario.REPORT,
        })
        out = run(ctx)
        self.assertEqual(self.acted(ctx), ["fix:R1", "land:1", "revalidate:1:j1"])
        self.assertEqual(calls["n"], 1)
        self.assertEqual([f["id"] for f in out["findings"]["stale"]], ["y"])
        self.assertNotIn("R2", out["findings"]["open"])

    def test_first_round_finding_on_another_build_triggers_nothing(self):
        for result in ({**FAILED, "commit": SHA_B}, {k: v for k, v in FAILED.items() if k != "commit"}):
            ctx = Ctx(args(build_sha=SHA_A), {"validate": result, "dedupe": dedupe(R1), "report": scenario.REPORT})
            out = run(ctx)
            self.assertEqual(self.acted(ctx), [], result)
            self.assertFalse(any(label.startswith("dedupe") for label, _ in ctx.calls), result)
            self.assertEqual([f["id"] for f in out["findings"]["stale"]], ["x"], result)

    def test_first_round_pins_build_sha(self):
        ctx = Ctx(args(build_sha=SHA_A), {"validate": PASSED, "dedupe": dedupe(), "report": scenario.REPORT})
        run(ctx)
        self.assertIn(SHA_A, next(p for label, p in ctx.calls if label.startswith("validate")))

    def test_bad_build_sha_is_rejected_before_dispatch(self):
        for bad in ("main", "abc", 7):
            ctx = Ctx(args(build_sha=bad), {})
            self.assertIn("build_sha", run(ctx)["error"], bad)
            self.assertEqual(ctx.calls, [], bad)

    def test_lanes_on_different_builds_trigger_nothing(self):
        def val(label, _prompt):
            return FAILED if label.endswith(":j1") else {**FAILED, "commit": SHA_B}

        ctx = Ctx(args(lanes=[{"profile": "web", "journeys": ["j1", "j2"]}]),
                  {"validate": val, "dedupe": dedupe(R1), "report": scenario.REPORT})
        out = run(ctx)
        self.assertEqual(self.acted(ctx), [])
        self.assertIn("build", out["hard_stop"])
        self.assertEqual(len(out["findings"]["stale"]), 2)

    # Invariant 4: the budget is checked before every fix and land; zero or less means no action.

    def test_zero_or_negative_budget_takes_no_action(self):
        for budget in (0, -1, "0"):
            ctx = Ctx(args(max_iter=budget), {
                "validate": FAILED, "dedupe": dedupe(R1), "fix": FIXED, "land": LANDED,
                "revalidate": PASSED, "report": scenario.REPORT,
            })
            out = run(ctx)
            self.assertEqual(self.acted(ctx), [], budget)
            self.assertIn("budget", out["hard_stop"], budget)
            self.assertEqual(out["findings"]["open"], ["R1"], budget)

    def test_malformed_budget_is_rejected_before_dispatch(self):
        for bad in ("three", True, 1.5, None):
            ctx = Ctx(args(max_iter=bad), {})
            self.assertIn("max_iter", run(ctx)["error"], bad)
            self.assertEqual(ctx.calls, [], bad)

    def test_missing_budget_defaults_to_three(self):
        a = args()
        del a["max_iter"]
        ctx = Ctx(a, {"validate": PASSED, "dedupe": dedupe(), "report": scenario.REPORT})
        self.assertEqual(run(ctx)["iterations"], 0)

    # Invariant 5: the workflow uses only names Crew's sandbox provides.

    def test_shipped_copies_use_only_sandbox_builtins(self):
        self.assertEqual(len(SHIPPED), 2)
        for path in SHIPPED:
            self.assertEqual(free_builtins(path) - SANDBOX_BUILTINS, set(), path)

    def test_unpinned_build_is_taken_from_the_validators_under_sandbox_builtins(self):
        ctx = Ctx(args(), {"validate": FAILED, "dedupe": once(R1), "fix": FIXED, "land": LANDED,
                           "revalidate": PASSED, "report": scenario.REPORT})
        out = run(ctx)
        self.assertIsNone(out["hard_stop"])
        self.assertEqual([f["id"] for f in out["findings"]["fixed"]], ["R1"])

    # Invariant 6: a defect's state follows the latest build that observed it.

    def test_fixed_defect_seen_again_on_a_newer_build_is_reopened(self):
        b, c1, c2 = "b" * 40, "c" * 40, "d" * 40
        r2 = {"id": "R2", "affected": [{"journey": "j1", "steps": ["s2"]}]}
        dds = iter([dedupe(R1), dedupe(r2), dedupe(R1)])
        lands = iter([{**LANDED, "commit": c1}, {**LANDED, "landed": ["R2"], "commit": c2}])
        reval = {
            "revalidate:1": {"state": "fail", "commit": c1, "findings": [{"id": "y"}],
                             "steps": [{"id": "s1", "state": "pass"}, {"id": "s2", "state": "fail"}]},
            "revalidate:2": {"state": "fail", "commit": c2, "findings": [{"id": "z"}],
                             "steps": [{"id": "s1", "state": "fail"}, {"id": "s2", "state": "pass"}]},
        }
        ctx = Ctx(args(), {
            "validate": {**FAILED, "commit": b}, "dedupe": lambda *_: next(dds), "fix": FIXED,
            "land": lambda *_: next(lands), "revalidate": lambda label, _p: reval[label.rsplit(":", 1)[0]],
            "report": scenario.REPORT,
        })
        out = run(ctx)
        self.assertEqual([f["id"] for f in out["findings"]["fixed"]], ["R2"])
        self.assertIn("R1", out["findings"]["open"])
        self.assertEqual(out["findings"]["reopened"], [{"id": "R1", "fixed_on": c1, "seen_on": c2}])
        self.assertEqual(sum(1 for label, _ in ctx.calls if label == "fix:R1"), 1)
        report = next(p for label, p in ctx.calls if label == "report")
        self.assertIn("reopened", report)

    def test_random_build_sequences_keep_state_on_the_latest_sighting(self):
        # Property: an id reported fixed was not returned by any dedupe after the round that credited it;
        # every id a dedupe returned after its credit is open and listed as reopened. Also runs every
        # path under sandbox builtins.
        pool = ["R1", "R2", "R3", "R4"]
        for seed in range(300):
            rng = random.Random(seed)
            sightings = []
            land_round = {}

            def reg(i):
                return {"id": i, "affected": [{"journey": "j1", "steps": [f"s{i}"]}]}

            def dd(_label, _prompt, rng=rng, sightings=sightings):
                ids = sorted(rng.sample(pool, rng.randint(0, len(pool))))
                sightings.append(ids)
                return dedupe(*[reg(i) for i in ids])

            def land(label, prompt, land_round=land_round):
                k = int(label.split(":")[1])
                sha = f"{k:040x}"
                land_round[sha] = k
                ids = [i for i in pool if f"'id': '{i}'" in prompt]
                return {"landed": ids, "not_landed": [], "gates": "pass", "commit": sha}

            def reval(label, _prompt, rng=rng):
                k = int(label.split(":")[1])
                return {"state": "fail", "commit": f"{k:040x}", "findings": [],
                        "steps": [{"id": f"s{i}", "state": rng.choice(["pass", "fail"])} for i in pool]}

            ctx = Ctx(args(max_iter=rng.randint(0, 4)), {
                "validate": {**FAILED, "commit": "e" * 40}, "dedupe": dd, "fix": FIXED,
                "land": land, "revalidate": reval, "report": scenario.REPORT,
            })
            out = run(ctx)["findings"]
            fixed = {f["id"]: land_round[f["commit"]] for f in out["fixed"]}
            for i, k in fixed.items():
                # dedupe call n (0-based) runs after iteration n's revalidation.
                self.assertFalse(any(i in s for s in sightings[k:]), (seed, i, k, sightings))
            for r in out.get("reopened", []):
                k = land_round[r["fixed_on"]]
                self.assertTrue(any(r["id"] in s for s in sightings[k:]), (seed, r))
                self.assertIn(r["id"], out["open"], seed)
                self.assertNotIn(r["id"], fixed, seed)
            self.assertFalse(set(fixed) & set(out["open"]), seed)

    # Invariant 7: a failed or errored recheck or dedupe never leaves or makes a fixed state. Every move to
    # fixed needs a successful dedupe on the latest build that no longer returns the finding; a finding a
    # failed step covers stays open with a gap entry. The Crew and stub runs agree on every input.

    def test_failed_final_dedupe_withdraws_every_fix(self):
        # X107: R1 passed on B, C shows R1 failing, then the final dedupe fails or raises.
        for final in (None, {"raise": "dedupe crashed"}):
            out = run_scenario(scenario.x107(final))
            f = out["findings"]
            self.assertEqual(out["hard_stop"], "dedupe failed", final)
            self.assertEqual(f["fixed"], [], final)
            self.assertEqual(sorted(f["open"]), ["R1", "R2"], final)
            self.assertTrue({"R1", "R2"} <= {g["id"] for g in f["gaps"]}, final)
            self.assertIn("R1", [r.get("id") for r in f["raw"]], final)

    def test_successful_final_dedupe_reopens_and_confirms(self):
        out = run_scenario(scenario.x107(scenario.dedupe("R1")))
        f = out["findings"]
        self.assertEqual([x["id"] for x in f["fixed"]], ["R2"])
        self.assertEqual(f["open"], ["R1"])
        self.assertEqual([r["id"] for r in f["reopened"]], ["R1"])

    def test_passing_recheck_alone_is_not_fixed(self):
        # The recheck passed, but the dedupe that would confirm it on that build failed.
        sc = scenario.x107(None)
        sc["exact"]["dedupe:1"] = None
        f = run_scenario(sc)["findings"]
        self.assertEqual(f["fixed"], [])
        self.assertEqual(f["open"], ["R1"])
        self.assertIn("R1", [g["id"] for g in f["gaps"]])

    def test_failed_recheck_keeps_the_finding_open_with_a_gap(self):
        sc = scenario.x107(None)
        sc["exact"]["revalidate:1:j1"] = {"raise": "validator crashed"}
        f = run_scenario(sc)["findings"]
        self.assertEqual(f["fixed"], [])
        self.assertIn("R1", f["open"])
        self.assertIn("R1", [g["id"] for g in f["gaps"]])

    def test_crashed_recheck_withdraws_every_fix(self):
        # X117: R1 fixed on B, R2 lands on C, and C's recheck crashes, times out or returns no rows. C was
        # never observed, so the empty dedupe on C confirms nothing: R1 and R2 both stay open with gaps.
        for recheck in (None, {"raise": "validator crashed"}, {"timeout": "validator timed out"},
                        {"state": "pass", "commit": scenario.sha(2), "steps": [{"id": "sR2", "state": "pass"}]}):
            f = run_scenario(scenario.x117(recheck))["findings"]
            self.assertEqual(f["fixed"], [], recheck)
            self.assertEqual(sorted(f["open"]), ["R1", "R2"], recheck)
            self.assertTrue({"R1", "R2"} <= {g["id"] for g in f["gaps"]}, recheck)
            self.assertEqual(f["reopened"], [], recheck)

    def test_observed_recheck_still_confirms(self):
        # The control for the case above: the same run with C's recheck answered confirms both fixes.
        sc = scenario.x117({"state": "pass", "commit": scenario.sha(2), "findings": [],
                            "steps": [{"id": "sR1", "state": "pass"}, {"id": "sR2", "state": "pass"}]})
        f = run_scenario(sc)["findings"]
        self.assertEqual(sorted(x["id"] for x in f["fixed"]), ["R1", "R2"])
        self.assertEqual(f["open"], [])

    def test_unwritten_report_fails_the_run(self):
        # X117: a report agent that raises, times out, returns nothing or names no report fails the run.
        for report in (None, {"raise": "report crashed"}, {"timeout": "t"}, {}, {"path": "/j/r.md"},
                       {"path": "/j/r.md", "commit": "main"}):
            with self.assertRaisesRegex(RuntimeError, "report", msg=report):
                run_scenario(scenario.report_only(report))
        out = run_scenario(scenario.report_only(scenario.REPORT))
        self.assertEqual(out["findings"]["open"], ["R1"])
        self.assertEqual(out["report"], scenario.REPORT)

    def test_unwritten_report_keeps_the_findings_in_the_error(self):
        with self.assertRaises(RuntimeError) as err:
            run_scenario(scenario.report_only(None))
        self.assertIn("R1", str(err.exception))

    def test_random_step_failures_never_leave_a_fixed_state(self):
        # Property: inject None or a raise into any step at random. A fixed id needs the last dedupe to have
        # succeeded, to have run after the last recheck, and not to have returned it. Every id any dedupe
        # returned is fixed or open, never both; after a failed last dedupe nothing is fixed and every
        # known id has a gap.
        # A crash, a timeout or a reply with no rows on the last build's validator leaves it unobserved,
        # so nothing is fixed; and a run whose report was not written fails instead of returning.
        def real(reply):
            return isinstance(reply, dict) and isinstance(reply.get("findings"), list) and "raise" not in reply

        for seed in range(400):
            sc = scenario.random_scenario(seed)
            ctx = ScenarioCtx(sc)
            written = real_report(sc["exact"]["report"])
            try:
                out = run(ctx)["findings"]
            except RuntimeError as exc:
                self.assertIn("report", str(exc), seed)
                self.assertFalse(written, seed)
                continue
            self.assertTrue(written, seed)
            fixed = [f["id"] for f in out["fixed"]]
            labels = [label for label, _ in ctx.calls]
            checks = [label for label in labels if label.startswith(("validate", "revalidate"))]
            if fixed:
                self.assertTrue(real(sc["exact"].get(checks[-1])), (seed, checks[-1]))
            dds = [i for i, label in enumerate(labels) if label.startswith("dedupe")]
            known = set()
            for i in dds:
                reply = sc["exact"].get(labels[i])
                if isinstance(reply, dict) and "regressions" in reply:
                    known |= {r["id"] for r in reply["regressions"]}
            self.assertEqual(set(fixed) | set(out["open"]), known, seed)
            self.assertFalse(set(fixed) & set(out["open"]), seed)
            if not fixed:
                continue
            last = dds[-1]
            reply = sc["exact"].get(labels[last])
            self.assertTrue(isinstance(reply, dict) and "regressions" in reply, (seed, labels))
            self.assertFalse(any(label.startswith("revalidate") for label in labels[last:]), (seed, labels))
            self.assertFalse(set(fixed) & {r["id"] for r in (reply or {}).get("regressions", [])}, seed)
        for seed in range(400):
            sc = scenario.random_scenario(seed, fail_rate=0.4)
            sc["exact"]["report"] = scenario.REPORT
            ctx = ScenarioCtx(sc)
            out = run(ctx)
            if out["hard_stop"] == "dedupe failed":
                f = out["findings"]
                self.assertEqual(f["fixed"], [], seed)
                self.assertTrue(set(f["open"]) <= {g["id"] for g in f["gaps"]}, seed)

    def test_crew_runner_and_stub_agree(self):
        # Parity: Kiro Crew's own WorkflowRunner and the stub ctx give the same findings for the same replies,
        # for each shipped copy. Needs Crew's Python; set KIROCREW_PYTHON or install Kiro Crew.
        py = crew_python()
        if not py:
            self.skipTest("Kiro Crew's Python is not installed; set KIROCREW_PYTHON")
        cases = [scenario.x107(None), scenario.x107({"raise": "x"}), scenario.x107(scenario.dedupe("R1"))]
        cases += [scenario.x117(None), scenario.x117({"raise": "x"}), scenario.x117({"timeout": "t"})]
        cases += [scenario.random_scenario(seed) for seed in range(12)]
        failing = [scenario.report_only(r) for r in (None, {"raise": "x"}, {"timeout": "t"}, {})]
        for path in SHIPPED:
            for n, sc in enumerate(failing):
                crew = run_crew(py, path, sc)
                self.assertFalse(crew["ok"], (path, n, crew))
                self.assertIn("report", crew["error"] or "", (path, n))
                with self.assertRaisesRegex(RuntimeError, "report"):
                    asyncio.run(load_from(path)(ScenarioCtx(sc)))
            for n, sc in enumerate(cases):
                crew = run_crew(py, path, sc)
                stub_failed = not real_report(sc["exact"]["report"])
                self.assertEqual(crew["ok"], not stub_failed, (path, n, crew))
                if stub_failed:
                    continue
                stub = asyncio.run(load_from(path)(ScenarioCtx(sc)))
                for key in ("fixed", "open", "reopened", "gaps", "parked"):
                    self.assertEqual(crew["result"]["findings"][key], stub["findings"][key], (path, n, key))
                self.assertEqual(crew["result"]["hard_stop"], stub["hard_stop"], (path, n))


if __name__ == "__main__":
    unittest.main()
