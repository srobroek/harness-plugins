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
import journey_campaign_scenario as scenario  # noqa: E402  # pyright: ignore[reportMissingImports]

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
X153_QUESTIONS = ["Q1", {"id": "Q1", "affected": [{"journey": "j1", "steps": ["S1"]}]}]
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



def load_ns(path=SRC):
    ns: dict = {"__builtins__": {n: getattr(builtins, n) for n in SANDBOX_BUILTINS | {"__build_class__"}}}
    with open(path, encoding="utf-8") as fh:
        exec(compile(fh.read(), path, "exec"), ns)
    return ns


def ids(rows):
    return [r["id"] for r in rows]


def acted(ctx):
    return [label for label, _ in ctx.calls if label.startswith(("fix", "land", "revalidate"))]


class Reducer(unittest.TestCase):
    """Table tests of reduce(state, event) alone: each row is an event sequence and the state it must leave."""

    def setUp(self):
        self.ns = load_ns()

    def play(self, events, max_iter=3, build: "str | None" = SHA_A):
        s = self.ns["initial"](max_iter, build)
        for e in events:
            s = self.ns["reduce"](s, e)
        return s

    def status(self, s):
        return {i: s["findings"][i]["status"] for i in s["order"]}

    def ok(self, journey, commit, steps, findings=()):
        return {"type": "validated", "journey": journey, "result": {
            "commit": commit, "findings": [{"id": f} for f in findings],
            "steps": [{"id": k, "state": v} for k, v in steps.items()]}}

    def test_reduce_is_pure(self):
        s0 = self.ns["initial"](3, SHA_A)
        before = json.dumps(s0, sort_keys=True)
        self.ns["reduce"](s0, self.ok("j1", SHA_A, {"s1": "fail"}))
        self.assertEqual(json.dumps(s0, sort_keys=True), before)

    def test_table(self):
        ded = {"type": "dedupe_ok", "journeys": ["j1"], "regressions": [R1]}
        clean = {"type": "dedupe_ok", "journeys": ["j1"], "regressions": []}
        fix = {"type": "fix_ok", "id": "R1", "fix": FIXED}
        land_b = {"type": "land", "ok": True, "commit": SHA_B, "landed": ["R1"]}
        rows = [
            # (name, events, R1 status, journey state)
            ("seen", [self.ok("j1", SHA_A, {"s1": "fail"}), ded], "open", "fail"),
            ("fixing", [self.ok("j1", SHA_A, {"s1": "fail"}), ded, fix], "fixing", "fail"),
            ("land failed", [self.ok("j1", SHA_A, {"s1": "fail"}), ded, fix,
                             {"type": "land", "ok": False, "commit": None, "landed": ["R1"]}], "open", "fail"),
            ("not landed", [self.ok("j1", SHA_A, {"s1": "fail"}), ded, fix,
                            {"type": "land", "ok": True, "commit": SHA_B, "landed": []}], "open", "fail"),
            ("landed, no recheck", [self.ok("j1", SHA_A, {"s1": "fail"}), ded, fix, land_b], "pending",
             "unverified"),
            ("recheck passed, not deduped", [self.ok("j1", SHA_A, {"s1": "fail"}), ded, fix, land_b,
                                             self.ok("j1", SHA_B, {"s1": "pass"})], "pending", "unverified"),
            ("verified", [self.ok("j1", SHA_A, {"s1": "fail"}), ded, fix, land_b,
                          self.ok("j1", SHA_B, {"s1": "pass"}), clean], "verified", "pass"),
            ("recheck on another build", [self.ok("j1", SHA_A, {"s1": "fail"}), ded, fix, land_b,
                                          self.ok("j1", SHA_A, {"s1": "pass"}), clean], "pending",
             "unverified"),
            ("crashed recheck", [self.ok("j1", SHA_A, {"s1": "fail"}), ded, fix, land_b,
                                 {"type": "validator_failed", "journey": "j1", "kind": "crash"}, clean],
             "pending", "unverified"),
            ("failed dedupe", [self.ok("j1", SHA_A, {"s1": "fail"}), ded, fix, land_b,
                               self.ok("j1", SHA_B, {"s1": "pass"}), {"type": "dedupe_failed"}], "pending",
             "unverified"),
            ("recheck failed", [self.ok("j1", SHA_A, {"s1": "fail"}), ded, fix, land_b,
                                self.ok("j1", SHA_B, {"s1": "fail"})], "open", "fail"),
            ("dedupe returned it", [self.ok("j1", SHA_A, {"s1": "fail"}), ded, fix, land_b,
                                    self.ok("j1", SHA_B, {"s1": "pass"}), ded], "open", "fail"),
            ("budget", [self.ok("j1", SHA_A, {"s1": "fail"}), ded, {"type": "finish", "why": "budget"}],
             "gap", "fail"),
            ("verified survives finish", [self.ok("j1", SHA_A, {"s1": "fail"}), ded, fix, land_b,
                                          self.ok("j1", SHA_B, {"s1": "pass"}), clean,
                                          {"type": "finish", "why": "budget"}], "verified", "pass"),
            ("new land re-verifies", [self.ok("j1", SHA_A, {"s1": "fail"}), ded, fix, land_b,
                                      self.ok("j1", SHA_B, {"s1": "pass"}), clean,
                                      {"type": "land", "ok": True, "commit": "c" * 40, "landed": []}],
             "pending", "unverified"),
        ]
        for name, events, want, journey in rows:
            s = self.play(events)
            self.assertEqual(self.status(s).get("R1"), want, name)
            self.assertEqual(self.ns["journey_state"](s, "j1"), journey, name)

    def test_x122_partial_landing_never_passes_the_journey(self):
        r2 = {"id": "R2", "affected": [{"journey": "j1", "steps": ["s2"]}]}
        s = self.play([
            self.ok("j1", SHA_A, {"s1": "fail", "s2": "fail"}),
            {"type": "dedupe_ok", "journeys": ["j1"], "regressions": [R1, r2]},
            {"type": "fix_ok", "id": "R1", "fix": FIXED}, {"type": "fix_ok", "id": "R2", "fix": FIXED},
            {"type": "land", "ok": True, "commit": SHA_B, "landed": ["R1"]},
            self.ok("j1", SHA_B, {"s1": "pass"}),
            {"type": "dedupe_ok", "journeys": ["j1"], "regressions": []},
        ])
        self.assertEqual(self.status(s), {"R1": "verified", "R2": "open"})
        self.assertEqual(self.ns["journey_state"](s, "j1"), "fail")
        plan = self.ns["schedule"](s, "dispatch-coder", ["j1"])
        self.assertEqual(plan["fix"], ["R2"])
        self.assertEqual(plan["recheck"], {"j1": ["s2"]})

    def test_stale_and_missing_build_record_but_never_count(self):
        s = self.play([self.ok("j1", SHA_B, {"s1": "pass"}, ["x"])])
        self.assertNotIn("j1", s["journeys"])
        self.assertEqual(ids(s["stale"]), ["x"])
        s = self.play([self.ok("j1", SHA_A, {"s1": "pass"})], build=None)
        self.assertEqual(s["journeys"], {})

    def test_no_affected_steps_is_a_gap_at_once(self):
        s = self.play([self.ok("j1", SHA_A, {"s1": "fail"}),
                       {"type": "dedupe_ok", "journeys": ["j1"], "regressions": [{"id": "R1", "journey": "j1"}]}])
        self.assertEqual(self.status(s), {"R1": "gap"})
        self.assertEqual(self.ns["schedule"](s, "dispatch-coder", ["j1"])["fix"], [])

    def test_x132_table(self):
        # GPT round 8 (X132). (name, events, R1 status, journey states, plan fix, product questions)
        sha_c = "c" * 40
        both = {"id": "R1", "affected": [{"journey": "j1", "steps": ["s1"]}, {"journey": "j2", "steps": ["t1"]}]}
        j1 = {"type": "dedupe_ok", "journeys": ["j1"], "regressions": [R1]}
        j12 = {"type": "dedupe_ok", "journeys": ["j1", "j2"], "regressions": [both]}
        fix = {"type": "fix_ok", "id": "R1", "fix": FIXED}
        land_b = {"type": "land", "ok": True, "commit": SHA_B, "landed": ["R1"]}
        land_c = {"type": "land", "ok": True, "commit": sha_c, "landed": ["R1"]}
        blocked = {"type": "validator_failed", "journey": "j2", "kind": "blocked"}
        clean = {"type": "dedupe_ok", "journeys": ["j1", "j2"], "regressions": []}
        on_a = [self.ok("j1", SHA_A, {"s1": "fail"}), self.ok("j2", SHA_A, {"t1": "fail"})]
        # R1 seen on j1 only, its fix lands on B, B fails both journeys and dedupe links R1 to j2 as well.
        late = on_a + [j1, fix, land_b, self.ok("j1", SHA_B, {"s1": "fail"}), self.ok("j2", SHA_B, {"t1": "fail"}),
                       j12, fix, land_c]
        early = on_a + [j12, fix, land_b, self.ok("j1", SHA_B, {"s1": "fail"}),
                        self.ok("j2", SHA_B, {"t1": "fail"}), j12, fix, land_c]
        question = {"type": "dedupe_ok", "journeys": ["j1"], "regressions": [], "questions": ["R1"]}
        again = [self.ok("j1", SHA_A, {"s1": "fail"}), j1, fix, land_b, self.ok("j1", SHA_B, {"s1": "fail"})]
        rows = [
            ("linked late, j2 blocked on C", late + [self.ok("j1", sha_c, {"s1": "pass"}), blocked, clean],
             "pending", {"j1": "unverified", "j2": "blocked"}, [], []),
            ("linked early, j2 blocked on C", early + [self.ok("j1", sha_c, {"s1": "pass"}), blocked, clean],
             "pending", {"j1": "unverified", "j2": "blocked"}, [], []),
            ("linked late, j2 not run on C", late + [self.ok("j1", sha_c, {"s1": "pass"}), clean],
             "pending", {"j1": "unverified", "j2": "unverified"}, [], []),
            ("linked late, j2 passed then blocked on C", late + [
                self.ok("j1", sha_c, {"s1": "pass"}), self.ok("j2", sha_c, {"t1": "pass"}), blocked, clean],
             "pending", {"j1": "unverified", "j2": "blocked"}, [], []),
            ("linked late, both pass on C", late + [
                self.ok("j1", sha_c, {"s1": "pass"}), self.ok("j2", sha_c, {"t1": "pass"}), clean],
             "verified", {"j1": "pass", "j2": "pass"}, [], []),
            ("linked late, budget ends", late + [self.ok("j1", sha_c, {"s1": "pass"}), blocked, clean,
                                                 {"type": "finish", "why": "budget"}],
             "gap", {"j1": "fail", "j2": "blocked"}, [], []),
            ("re-triaged as a question", again + [question], "needs-human", {"j1": "fail"}, [], ["R1"]),
            ("regression control", again + [j1], "open", {"j1": "fail"}, ["R1"], []),
            ("question, then dedupe returns it", again + [question, j1], "needs-human", {"j1": "fail"}, [],
             ["R1"]),
            ("question, fix and land ignored", again + [question, fix, land_c, self.ok("j1", sha_c, {"s1": "pass"}),
                                                       clean], "needs-human", {"j1": "fail"}, [], ["R1"]),
            ("question survives finish", again + [question, {"type": "finish", "why": "budget"}], "needs-human",
             {"j1": "fail"}, [], ["R1"]),
            ("regression triaged as a question", [self.ok("j1", SHA_A, {"s1": "fail"}), {
                "type": "dedupe_ok", "journeys": ["j1"], "regressions": [{**R1, "triage": "product-question"}]}],
             "needs-human", {"j1": "fail"}, [], ["R1"]),
            ("new bare question pins the deduped journey", [self.ok("j1", SHA_A, {"s1": "fail"}), {
                **question}], "needs-human", {"j1": "fail"}, [], ["R1"]),
        ]
        for name, events, want, journeys, fix_plan, questions in rows:
            s = self.play(events)
            self.assertEqual(self.status(s).get("R1"), want, name)
            for j, state in journeys.items():
                self.assertEqual(self.ns["journey_state"](s, j), state, (name, j))
            plan = self.ns["schedule"](s, "dispatch-coder", list(journeys))
            if not plan["stop"]:
                self.assertEqual(plan["fix"], fix_plan, name)
            out = self.ns["summarize"](s, list(journeys))["findings"]
            self.assertEqual(out["product_questions"], questions, name)
            self.assertEqual(ids(out["needs_human"]), ["R1"] if want == "needs-human" else [], name)
            if want != "verified":
                self.assertNotIn("R1", ids(out["fixed"]), name)
                self.assertIn("R1", out["open"], name)

    def test_x132_question_steps_are_not_rechecked(self):
        s = self.play([self.ok("j1", SHA_A, {"s1": "fail"}),
                       {"type": "dedupe_ok", "journeys": ["j1"], "regressions": [R1]},
                       {"type": "dedupe_ok", "journeys": ["j1"], "regressions": [], "questions": ["R1"]}])
        plan = self.ns["schedule"](s, "dispatch-coder", ["j1"])
        self.assertEqual((plan["fix"], plan["recheck"], plan["done"]), ([], {}, True))

    def test_x153_question_blocks_only_its_journeys(self):
        # GPT round 11 (X153): a needs-human finding fails exactly the journeys it is linked to. A question is
        # linked by the dedupe's affected rows, else by the validator findings that raised it, else by the one
        # journey the dedupe covered. (name, extra events, question, Q1's journeys, journey states)
        j2_pass = self.ok("j2", SHA_A, {"t1": "pass"})
        q_obj = {"id": "Q1", "affected": [{"journey": "j1", "steps": ["s1"]}]}
        rows = [
            ("bare id raised by j1", [self.ok("j1", SHA_A, {"s1": "fail"}, ["Q1"]), j2_pass], "Q1",
             ["j1"], {"j1": "fail", "j2": "pass"}),
            ("object names j1", [self.ok("j1", SHA_A, {"s1": "fail"}), j2_pass], q_obj,
             ["j1"], {"j1": "fail", "j2": "pass"}),
            ("object names j1, j2 raised nothing", [self.ok("j1", SHA_A, {"s1": "pass"}), j2_pass], q_obj,
             ["j1"], {"j1": "fail", "j2": "pass"}),
            ("bare id raised by both", [self.ok("j1", SHA_A, {"s1": "fail"}, ["Q1"]),
                                       self.ok("j2", SHA_A, {"t1": "pass"}, ["Q1"])], "Q1",
             ["j1", "j2"], {"j1": "fail", "j2": "fail"}),
            ("bare id raised by none of two", [self.ok("j1", SHA_A, {"s1": "fail"}), j2_pass], "Q1",
             [], {"j1": "fail", "j2": "pass"}),
            ("bare id, one journey covered", [self.ok("j1", SHA_A, {"s1": "pass"})], "Q1",
             ["j1"], {"j1": "fail"}),
        ]
        for name, runs, q, linked, journeys in rows:
            covered = sorted({e["journey"] for e in runs})
            s = self.play(runs + [{"type": "dedupe_ok", "journeys": covered, "regressions": [],
                                   "questions": [q]}])
            f = s["findings"]["Q1"]
            self.assertEqual(f["status"], "needs-human", name)
            self.assertEqual(sorted(a[0] for a in f["affected"]), linked, name)
            for j, state in journeys.items():
                self.assertEqual(self.ns["journey_state"](s, j), state, (name, j))
            out = self.ns["summarize"](s, list(journeys))
            self.assertEqual(out["findings"]["product_questions"], ["Q1"], name)
            self.assertEqual(ids(out["findings"]["needs_human"]), ["Q1"], name)

    def test_x140_scope_table(self):
        # GPT round 9 (X140): a journey's verdict depends only on the steps in scope. Out-of-scope steps,
        # skipped or extra, are ignored; an in-scope skipped step is unobserved and keeps any earlier result.
        # (name, events, R1 status or None, journey state)
        clean = {"type": "dedupe_ok", "journeys": ["j1"], "regressions": []}
        ded = {"type": "dedupe_ok", "journeys": ["j1"], "regressions": [R1]}
        fix = {"type": "fix_ok", "id": "R1", "fix": FIXED}
        land_b = {"type": "land", "ok": True, "commit": SHA_B, "landed": ["R1"]}

        def run_(commit, steps, scope=None):
            return {**self.ok("j1", commit, steps), "mode": "full" if scope is None else f"changed-only({','.join(scope)})"}

        landed = [run_(SHA_A, {"s1": "fail"}), ded, fix, land_b]
        rows = [
            ("scoped pass", [run_(SHA_A, {"s2": "pass"}, ["s2"]), clean], None, "pass"),
            ("scoped pass, out-of-scope skipped", [run_(SHA_A, {"s1": "skipped", "s2": "pass"}, ["s2"]), clean],
             None, "pass"),
            ("scoped pass, out-of-scope extra fail", [run_(SHA_A, {"s1": "fail", "s2": "pass"}, ["s2"]), clean],
             None, "pass"),
            ("scoped step skipped", [run_(SHA_A, {"s2": "skipped"}, ["s2"]), clean], None, "unverified"),
            ("full run, one step skipped", [run_(SHA_A, {"s1": "skipped", "s2": "pass"}), clean], None,
             "unverified"),
            ("in-scope skip keeps an earlier fail", [run_(SHA_A, {"s2": "fail"}),
                                                    run_(SHA_A, {"s2": "skipped"}, ["s2"]), clean], None, "fail"),
            ("in-scope skip keeps an earlier pass", [run_(SHA_A, {"s2": "pass"}),
                                                    run_(SHA_A, {"s2": "skipped"}, ["s2"]), clean], None, "pass"),
            ("affected step skipped cannot verify", landed + [run_(SHA_B, {"s1": "skipped"}, ["s1"]), clean],
             "pending", "unverified"),
            ("affected step passes in scope", landed + [run_(SHA_B, {"s1": "pass", "s2": "skipped"}, ["s1"]),
                                                       clean], "verified", "pass"),
            ("out-of-scope fail does not reopen", landed + [run_(SHA_B, {"s1": "pass"}, ["s1"]), clean,
                                                           run_(SHA_B, {"s1": "fail", "s2": "pass"}, ["s2"]),
                                                           clean], "verified", "pass"),
        ]
        for name, events, want, journey in rows:
            s = self.play(events)
            self.assertEqual(self.status(s).get("R1"), want, name)
            self.assertEqual(self.ns["journey_state"](s, "j1"), journey, name)

    def test_x150_mode_table(self):
        # GPT round 10 (X147): in_scope gives every mode its step set; a skipped row in each mode. The reducer
        # records only that set and the scheduler reruns only it, so smoke never fails or rechecks a step it
        # skipped, while explicit requirements from live findings and earlier evidence on the build still hold.
        # (name, events, R1 status or None, journey state, dispatch-coder recheck)
        clean = {"type": "dedupe_ok", "journeys": ["j1"], "regressions": []}

        def run_(commit, steps, mode):
            return {**self.ok("j1", commit, steps), "mode": mode}

        landed = [run_(SHA_A, {"s1": "fail"}, "full"), {"type": "dedupe_ok", "journeys": ["j1"], "regressions": [R1]},
                  {"type": "fix_ok", "id": "R1", "fix": FIXED},
                  {"type": "land", "ok": True, "commit": SHA_B, "landed": ["R1"]}]
        skip1 = {"s1": "skipped", "s2": "pass"}
        rows = [
            ("full pass", [run_(SHA_A, {"s1": "pass", "s2": "pass"}, "full"), clean], None, "pass", {}),
            ("full, s1 skipped", [run_(SHA_A, skip1, "full"), clean], None, "unverified", {"j1": ["s1"]}),
            ("changed-only(s2), s1 skipped", [run_(SHA_A, skip1, "changed-only(s2)"), clean], None, "pass", {}),
            ("changed-only(s1,s2), s1 skipped", [run_(SHA_A, skip1, "changed-only(s1,s2)"), clean], None,
             "unverified", {"j1": ["s1"]}),
            ("changed-only(s1,s2), s1 omitted", [run_(SHA_A, {"s2": "pass"}, "changed-only(s1,s2)"), clean], None,
             "unverified", {"j1": ["s1"]}),
            ("smoke pass", [run_(SHA_A, {"s2": "pass"}, "smoke"), clean], None, "pass", {}),
            ("smoke, s1 skipped", [run_(SHA_A, skip1, "smoke"), clean], None, "pass", {}),
            ("smoke, all skipped", [run_(SHA_A, {"s1": "skipped"}, "smoke"), clean], None, "unverified",
             {"j1": None}),
            ("smoke skip keeps an earlier fail", [run_(SHA_A, {"s1": "fail", "s2": "pass"}, "full"),
                                                 run_(SHA_A, skip1, "smoke"), clean], None, "fail", {"j1": ["s1"]}),
            ("smoke skip keeps an earlier pass", [run_(SHA_A, {"s1": "pass", "s2": "pass"}, "full"),
                                                 run_(SHA_A, skip1, "smoke"), clean], None, "pass", {}),
            ("smoke skip of a finding's step", landed + [run_(SHA_B, skip1, "smoke"), clean], "pending",
             "unverified", {"j1": ["s1"]}),
            ("smoke pass of a finding's step", landed + [run_(SHA_B, {"s1": "pass", "s2": "skipped"}, "smoke"),
                                                        clean], "verified", "pass", {}),
        ]
        for name, events, want, journey, recheck in rows:
            s = self.play(events)
            self.assertEqual(self.status(s).get("R1"), want, name)
            self.assertEqual(self.ns["journey_state"](s, "j1"), journey, name)
            self.assertEqual(self.ns["schedule"](s, "dispatch-coder", ["j1"])["recheck"], recheck, name)
            # report-only never rechecks, in any mode.
            plan = self.ns["schedule"](s, "report-only", ["j1"])
            self.assertEqual((plan["recheck"], plan["done"]), ({}, True), name)

    def test_x140_scope_of_reads_the_mode(self):
        scope_of = self.ns["scope_of"]
        self.assertEqual(scope_of("changed-only(S2)"), ["S2"])
        self.assertEqual(scope_of("changed-only(S3, S3a)"), ["S3", "S3a"])
        self.assertEqual(scope_of("changed-only(['s1', 's2']) against " + SHA_B), ["s1", "s2"])
        for mode in ("full", "smoke", "", None, "changed-only()"):
            self.assertIsNone(scope_of(mode), mode)


class Oracle(unittest.TestCase):
    """Property: random event sequences through reduce agree with a small oracle and meet the invariants."""

    POOL = ["R1", "R2", "R3"]
    JOURNEYS = ["j1", "j2"]

    def oracle(self, events, build):
        # An independent replay over journeys j1 and j2. Finding Ri breaks step sRi of each journey a dedupe
        # linked it to; later dedupes can link more. A blocked or unrun step never counts as passing, and a
        # product question parks its finding as needs-human for good. A question links only the journeys the
        # dedupe names for it, else those whose undeduped findings on this build raised it, else the one journey
        # the dedupe covered; it fails those journeys and no others.
        status, affected, verified_once, reopened = {}, {}, set(), []
        steps = {j: {} for j in self.JOURNEYS}
        known = {j: [] for j in self.JOURNEYS}
        on = {j: False for j in self.JOURNEYS}
        covered = {j: True for j in self.JOURNEYS}
        blocked = {j: False for j in self.JOURNEYS}
        raised = {j: set() for j in self.JOURNEYS}
        questions = []

        def reopen(r):
            if status[r] in ("pending", "verified") and r in verified_once:
                reopened.append(r)
                verified_once.discard(r)
            status[r] = "open"

        def ask(r, js):
            if r not in status:
                status[r], affected[r] = "needs-human", {}
            elif status[r] != "gap":
                status[r] = "needs-human"
            for j, sts in js.items():
                affected[r].setdefault(j, set()).update(sts)
            if r not in questions:
                questions.append(r)

        for e in events:
            t = e["type"]
            if t == "validated" and e["result"]["commit"] == build:
                j = e["journey"]
                on[j], covered[j], blocked[j] = True, False, False
                raised[j] |= {x["id"] for x in e["result"]["findings"]}
                listed = e["result"]["steps"]
                # The steps the run is judged on: changed-only names them, smoke is what ran plus what a live
                # finding needs of j, and full is everything listed.
                if self.named(e) is not None:
                    scope = set(self.named(e))
                elif e["mode"] == "smoke":
                    scope = {st["id"] for st in listed if st["state"] != "skipped"}
                    for r, v in status.items():
                        if v not in ("gap", "needs-human"):
                            scope |= affected[r].get(j, set())
                else:
                    scope = {st["id"] for st in listed}
                for st in listed:
                    if st["id"] in scope and st["state"] != "skipped":
                        steps[j][st["id"]] = st["state"]
                for sid in scope:
                    if sid not in known[j]:
                        known[j].append(sid)
                for r, v in status.items():
                    if v in ("pending", "verified") and any(
                            steps[jj].get(st) == "fail" for jj, sts in affected[r].items() for st in sts):
                        reopen(r)
            elif t == "validator_failed" and e["kind"] == "blocked":
                blocked[e["journey"]] = True
            elif t == "dedupe_ok":
                seen = [j for j in e["journeys"] if on[j]]
                pending = {j: set(raised[j]) for j in seen}
                for j in seen:
                    covered[j], raised[j] = True, set()
                for g in e["regressions"]:
                    r, rows = g["id"], {a["journey"]: set(a["steps"]) for a in g["affected"]}
                    if g.get("triage") == "product-question":
                        ask(r, rows)
                        continue
                    if r not in status:
                        status[r], affected[r] = "open", rows
                        continue
                    for j, sts in rows.items():
                        affected[r].setdefault(j, set()).update(sts)
                    if status[r] not in ("gap", "needs-human"):
                        reopen(r)
                for q in e.get("questions") or []:
                    if isinstance(q, dict):
                        q, links = q["id"], {a["journey"]: set(a["steps"]) for a in q["affected"]}
                    else:
                        links = {j: set() for j in seen if q in pending[j]}
                    if not links and q not in status and len(seen) == 1:
                        links = {seen[0]: set()}
                    ask(q, links)
                for r, v in status.items():
                    if v == "pending" and all(on[j] and covered[j] and not blocked[j]
                                              and all(steps[j].get(st) == "pass" for st in sts)
                                              for j, sts in affected[r].items()):
                        status[r] = "verified"
                        verified_once.add(r)
            elif t == "fix_ok" and status.get(e["id"]) == "open":
                status[e["id"]] = "fixing"
            elif t == "land":
                if e["ok"]:
                    build = e["commit"]
                    for j in self.JOURNEYS:
                        steps[j], on[j], raised[j] = {}, False, set()
                for r, v in status.items():
                    if v == "fixing":
                        status[r] = "pending" if e["ok"] and r in e["landed"] else "open"
                    elif v == "verified" and e["ok"]:
                        status[r] = "pending"
        journey = {j: bool(known[j] and on[j] and covered[j] and not blocked[j]
                           and all(steps[j].get(k) == "pass" for k in known[j])
                           and all(v == "verified" for r, v in status.items() if j in affected[r]))
                   for j in self.JOURNEYS}
        return status, reopened, journey, questions, affected, known

    MODES = ["full", "smoke", "changed-only"]

    @staticmethod
    def named(e):
        # The step ids a changed-only mode string names, parsed here without the workflow's scope_of.
        m = e["mode"]
        return m[len("changed-only("):-1].split(",") if m.startswith("changed-only(") else None

    def events(self, rng):
        builds = [f"{k + 1:040x}" for k in range(4)]
        cur, out = builds[0], []

        def some(pool, p):
            return [x for x in pool if rng.random() < p]

        for _ in range(rng.randint(1, 25)):
            roll = rng.random()
            if roll < 0.35:
                commit = cur if rng.random() < 0.85 else rng.choice(builds)
                steps = [{"id": "s" + r, "state": rng.choice(["pass", "fail", "skipped"])}
                         for r in some(self.POOL, 0.6)]
                # Every mode; a changed-only run names its steps, and the validator may list others.
                mode = rng.choice(self.MODES)
                if mode == "changed-only":
                    mode = "changed-only(" + ",".join("s" + r for r in (some(self.POOL, 0.5) or ["R1"])) + ")"
                out.append({"type": "validated", "journey": rng.choice(self.JOURNEYS), "mode": mode,
                            "result": {"commit": commit, "steps": steps,
                                       "findings": [{"id": r} for r in some(self.POOL, 0.3)]}})
            elif roll < 0.43:
                out.append({"type": "validator_failed", "journey": rng.choice(self.JOURNEYS),
                            "kind": rng.choice(["crash", "timeout", "blocked"])})
            elif roll < 0.63:
                regs = []
                for r in some(self.POOL, 0.3):
                    js = some(self.JOURNEYS, 0.6) or [rng.choice(self.JOURNEYS)]
                    reg = {"id": r, "affected": [{"journey": j, "steps": ["s" + r]} for j in js]}
                    if rng.random() < 0.1:
                        reg["triage"] = "product-question"
                    regs.append(reg)
                # A question is a bare id, or an object that names the journeys and steps it affects.
                qs = [q if rng.random() < 0.5 else {"id": q, "affected": [
                    {"journey": j, "steps": ["s" + q]} for j in (some(self.JOURNEYS, 0.5) or [rng.choice(self.JOURNEYS)])]}
                    for q in some(self.POOL, 0.12)]
                out.append({"type": "dedupe_ok", "journeys": some(self.JOURNEYS, 0.8), "regressions": regs,
                            "questions": qs})
            elif roll < 0.67:
                out.append({"type": "dedupe_failed"})
            elif roll < 0.82:
                out.append({"type": "fix_ok", "id": rng.choice(self.POOL), "fix": FIXED})
            elif roll < 0.85:
                out.append({"type": "fix_failed", "id": rng.choice(self.POOL)})
            else:
                ok = rng.random() < 0.8
                if ok:
                    cur = builds[min(builds.index(cur) + 1, len(builds) - 1)]
                out.append({"type": "land", "ok": ok, "commit": cur if ok else None,
                            "landed": some(self.POOL, 0.6)})
        return builds[0], out

    def test_random_event_sequences_match_the_oracle(self):
        ns = load_ns()
        for seed in range(3000):
            rng = random.Random(seed)
            b0, events = self.events(rng)
            s = ns["initial"](3, b0)
            for e in events:
                s = ns["reduce"](s, e)
            want, reopened, journey, questions, affected, known = self.oracle(events, b0)
            got = {i: s["findings"][i]["status"] for i in s["order"]}
            self.assertEqual(got, want, (seed, events))
            self.assertEqual(ids(s["reopened"]), reopened, seed)
            self.assertEqual(s["questions"], questions, seed)
            for j in self.JOURNEYS:
                state = ns["journey_state"](s, j)
                self.assertEqual(state == "pass", journey[j], (seed, j, state, events))
            # A needs-human finding is never scheduled for a fix and never reported fixed.
            plan = ns["schedule"](s, "dispatch-coder", self.JOURNEYS)
            # One scope for the reducer and the scheduler: a recorded step is one its run's mode put in scope,
            # and a rechecked step is a recorded one or one a live finding names.
            for j in self.JOURNEYS:
                self.assertEqual(set(s["journeys"].get(j, {"known": []})["known"]), set(known[j]), (seed, j))
                live = {st for r, v in got.items() if v not in ("gap", "needs-human")
                        for st in affected[r].get(j, set())}
                for st in plan["recheck"].get(j) or []:
                    self.assertIn(st, set(known[j]) | live, (seed, j, st))
            self.assertEqual(plan["fix"] if not plan["stop"] else [], [] if plan["stop"] else
                             [i for i in s["order"] if got[i] == "open"], seed)
            view = ns["summarize"](s, self.JOURNEYS)["findings"]
            self.assertEqual(ids(view["needs_human"]), [i for i in s["order"] if got[i] == "needs-human"], seed)
            self.assertFalse(set(ids(view["needs_human"])) & set(ids(view["fixed"])), seed)
            # Soundness, by the event log: a verified finding's last landing included it, nothing after
            # that landing showed it, and every affected step, including ones linked late, was last seen
            # passing on the final build in a journey that is not blocked.
            lands = [k for k, e in enumerate(events) if e["type"] == "land" and e["ok"]]
            for r, v in got.items():
                if v != "verified":
                    continue
                self.assertTrue(lands, seed)
                last = lands[-1]
                after = events[last + 1:]
                self.assertFalse(any(e["type"] == "dedupe_ok" and r in ids(e["regressions"]) for e in after), seed)
                self.assertFalse(any(e["type"] == "dedupe_ok" and r in [q["id"] if isinstance(q, dict) else q
                                                                        for q in e["questions"]]
                                     for e in events), seed)
                for j, sts in affected[r].items():
                    self.assertFalse(s["journeys"][j]["blocked"], (seed, r, j))
                    for st in sts:
                        # Only an in-scope result that is not skipped observes the step.
                        runs = [x["state"] for e in after if e["type"] == "validated" and e["journey"] == j
                                and e["result"]["commit"] == s["build"] for x in e["result"]["steps"]
                                if x["id"] == st and x["state"] != "skipped"
                                and (self.named(e) is None or st in self.named(e))]
                        self.assertEqual(runs[-1:], ["pass"], (seed, r, j))
                self.assertTrue(any(e["type"] == "land" and e["ok"] and r in e["landed"] for e in events), seed)
            # finish(why) leaves no finding between open and verified.
            done = ns["reduce"](s, {"type": "finish", "why": "budget"})
            self.assertTrue(all(f["status"] in ("verified", "gap", "needs-human")
                                for f in done["findings"].values()), seed)


class JourneyCampaignWorkflow(unittest.TestCase):
    """Table tests through the workflow: every case GPT raised in rounds X50 to X122, and their controls."""

    # X50: report-only and budget exits keep open ids; land gates count; empty steps cannot pass.

    def test_x50_report_only_keeps_open_defects(self):
        ctx = Ctx(args(fix_loop="report-only"), {"validate": FAILED, "dedupe": dedupe(R1), "report": scenario.REPORT})
        out = run(ctx)
        self.assertEqual(out["per_journey"], {"j1": "fail"})
        self.assertEqual(out["findings"]["open"], ["R1"])
        self.assertIsNone(out["hard_stop"])
        self.assertEqual(acted(ctx), [])

    def test_x140_out_of_scope_skipped_step_keeps_a_scoped_pass(self):
        # X140's paired runs: changed-only(S2), S2 passes; listing S1 as skipped must not change the verdict.
        lanes = [{"profile": "web", "journeys": [{"path": "j1", "mode": "changed-only(S2)"}]}]
        s2 = {"id": "S2", "state": "pass"}
        for steps in ([s2], [{"id": "S1", "state": "skipped"}, s2], [{"id": "S1", "state": "fail"}, s2]):
            reply = {"state": "pass", "commit": SHA_A, "steps": steps, "findings": []}
            ctx = Ctx(args(fix_loop="report-only", lanes=lanes),
                      {"validate": reply, "dedupe": dedupe(), "report": scenario.REPORT})
            out = run(ctx)
            self.assertEqual(out["per_journey"], {"j1": "pass"}, steps)
            self.assertEqual(out["findings"]["open"], [], steps)
        # Control: the in-scope step skipped is unobserved, not a pass.
        reply = {"state": "pass", "commit": SHA_A, "steps": [{"id": "S2", "state": "skipped"}], "findings": []}
        ctx = Ctx(args(fix_loop="report-only", lanes=lanes),
                  {"validate": reply, "dedupe": dedupe(), "report": scenario.REPORT})
        self.assertEqual(run(ctx)["per_journey"], {"j1": "unverified"})

    def test_x150_every_mode_with_a_skipped_row(self):
        # GPT round 10 (X147): the same skipped row in every mode, under report-only and dispatch-coder.
        # (mode, steps, journey verdict, revalidate calls under dispatch-coder)
        skip1 = {"S1": "skipped", "S2": "pass"}
        rows = [
            ("full", {"S1": "pass", "S2": "pass"}, "pass", []),
            ("full", skip1, "unverified", ["revalidate:1:j1", "revalidate:2:j1", "revalidate:3:j1"]),
            ("changed-only(S2)", skip1, "pass", []),
            ("changed-only(S1,S2)", skip1, "unverified", ["revalidate:1:j1", "revalidate:2:j1", "revalidate:3:j1"]),
            ("smoke", {"S2": "pass"}, "pass", []),
            ("smoke", skip1, "pass", []),
        ]
        for mode, steps, want, rechecks in rows:
            for fix_loop in ("report-only", "dispatch-coder"):
                sc = scenario.x150(mode, steps, fix_loop)
                ctx = ScenarioCtx(sc)
                out = run(ctx)
                self.assertEqual(out["per_journey"], {"j1": want}, (mode, steps, fix_loop))
                self.assertEqual(out["findings"]["open"], [], (mode, steps, fix_loop))
                got = [label for label, _ in ctx.calls if label.startswith("revalidate")]
                self.assertEqual(got, rechecks if fix_loop == "dispatch-coder" else [], (mode, steps, fix_loop))

    def test_x50_budget_exhaustion_keeps_every_defect_open_with_a_gap(self):
        r2 = {"id": "R2", "affected": [{"journey": "j1", "steps": ["s1"]}]}
        calls = {"n": 0}

        def dd(_label, _prompt):
            calls["n"] += 1
            return dedupe(R1) if calls["n"] == 1 else dedupe(R1, r2)

        ctx = Ctx(args(max_iter=1), {"validate": FAILED, "dedupe": dd, "fix": FIXED, "land": LANDED,
                                     "revalidate": FAILED, "report": scenario.REPORT})
        out = run(ctx)
        self.assertIn("budget", out["hard_stop"])
        self.assertEqual(out["findings"]["open"], ["R1", "R2"])
        self.assertEqual(ids(out["findings"]["gaps"]), ["R1", "R2"])

    def test_x50_failed_post_land_gates_credit_no_fix(self):
        ctx = Ctx(args(), {"validate": FAILED, "dedupe": dedupe(R1), "fix": FIXED,
                           "land": {"landed": ["R1"], "not_landed": [], "gates": "fail"},
                           "revalidate": PASSED, "report": scenario.REPORT})
        out = run(ctx)
        self.assertEqual(out["findings"]["fixed"], [])
        self.assertIn("post-land gates", " ".join(e["why"] for e in out["findings"]["errors"]))
        self.assertEqual(out["build"], SHA_A)

    def test_x50_land_prompt_names_the_branch_and_review_path(self):
        ctx = Ctx(args(), {"validate": FAILED, "dedupe": once(R1), "fix": FIXED,
                           "land": {**LANDED, "commit": SHA_B}, "revalidate": {**PASSED, "commit": SHA_B},
                           "report": scenario.REPORT})
        out = run(ctx)
        land = next(p for label, p in ctx.calls if label.startswith("land"))
        self.assertIn("integration", land)
        self.assertIn("reviewed", land)
        self.assertEqual(ids(out["findings"]["fixed"]), ["R1"])
        self.assertEqual(out["findings"]["fixed"][0]["commit"], SHA_B)
        self.assertEqual(out["per_journey"], {"j1": "pass"})

    def test_dispatch_coder_requires_land_branch(self):
        self.assertIn("land_branch", run(Ctx(args(land_branch=""), {}))["error"])

    def test_x50_missing_steps_is_a_gap_and_never_fixed(self):
        for reg in ({"id": "R1", "journey": "j1"}, {"id": "R1", "journey": "j1", "steps": []},
                    {"id": "R1", "affected": [{"journey": "j1", "steps": []}]}):
            ctx = Ctx(args(), {"validate": FAILED, "dedupe": dedupe(reg), "fix": FIXED, "land": LANDED,
                               "revalidate": PASSED, "report": scenario.REPORT})
            out = run(ctx)
            self.assertEqual(out["findings"]["fixed"], [], reg)
            self.assertEqual(ids(out["findings"]["gaps"]), ["R1"], reg)
            self.assertFalse(any(label.startswith("fix") for label, _ in ctx.calls), reg)

    def test_x50_every_affected_journey_needs_passing_evidence(self):
        reg = {"id": "R1", "affected": [{"journey": "j1", "steps": ["s1"]}, {"journey": "j2", "steps": ["s1"]}]}

        def reval(label, _prompt):
            return {**PASSED, "commit": SHA_B} if label.endswith(":j1") else None

        ctx = Ctx(args(lanes=[{"profile": "web", "journeys": ["j1", "j2"]}]), {
            "validate": FAILED, "dedupe": dedupe(reg), "fix": FIXED, "land": {**LANDED, "commit": SHA_B},
            "revalidate": reval, "report": scenario.REPORT})
        out = run(ctx)
        self.assertEqual(out["findings"]["fixed"], [])
        self.assertEqual(ids(out["findings"]["gaps"]), ["R1"])

    # X71: a result counts only on the exact build; blocked lanes and failed dedupe keep findings.

    def test_x71_pass_on_another_build_is_not_credited(self):
        ctx = Ctx(args(), {"validate": FAILED, "dedupe": dedupe(R1), "fix": FIXED, "land": {**LANDED, "commit": SHA_B},
                           "revalidate": PASSED, "report": scenario.REPORT})
        out = run(ctx)
        self.assertEqual(out["findings"]["fixed"], [])
        self.assertNotEqual(out["per_journey"]["j1"], "pass")

    def test_x71_pass_without_a_build_is_not_credited(self):
        no_commit = {k: v for k, v in PASSED.items() if k != "commit"}
        ctx = Ctx(args(), {"validate": FAILED, "dedupe": dedupe(R1), "fix": FIXED, "land": {**LANDED, "commit": SHA_B},
                           "revalidate": no_commit, "report": scenario.REPORT})
        self.assertEqual(run(ctx)["findings"]["fixed"], [])

    def test_x71_land_without_an_immutable_sha_credits_nothing(self):
        for commit in (None, "", "integration", "abc", "g" * 40):
            land = {**LANDED, "commit": commit} if commit is not None else {
                k: v for k, v in LANDED.items() if k != "commit"}
            ctx = Ctx(args(), {"validate": FAILED, "dedupe": dedupe(R1), "fix": FIXED, "land": land,
                               "revalidate": PASSED, "report": scenario.REPORT})
            out = run(ctx)
            self.assertEqual(out["findings"]["fixed"], [], commit)
            self.assertEqual(out["build"], SHA_A, commit)

    def test_fix_without_its_commit_does_not_land(self):
        ctx = Ctx(args(), {"validate": FAILED, "dedupe": dedupe(R1), "fix": {"branch": "b", "gates": "pass"},
                           "land": LANDED, "revalidate": PASSED, "report": scenario.REPORT})
        out = run(ctx)
        self.assertEqual(out["findings"]["fixed"], [])
        self.assertFalse(any(label.startswith("land") for label, _ in ctx.calls))

    def test_revalidate_prompt_pins_the_landed_sha(self):
        ctx = Ctx(args(), {"validate": FAILED, "dedupe": once(R1), "fix": FIXED, "land": {**LANDED, "commit": SHA_B},
                           "revalidate": {**PASSED, "commit": SHA_B}, "report": scenario.REPORT})
        run(ctx)
        self.assertIn(SHA_B, next(p for label, p in ctx.calls if label.startswith("revalidate")))

    def two_lanes(self):
        return args(lanes=[{"profile": "web", "journeys": ["j1"]}, {"profile": "cli", "journeys": ["j2"]}])

    def test_x71_blocked_lane_keeps_findings_from_working_lanes(self):
        blocked = {"state": "blocked", "steps": [], "findings": []}
        ctx = Ctx(self.two_lanes(), {"validate": lambda label, _p: FAILED if label.endswith(":j1") else blocked,
                                     "dedupe": dedupe(R1), "report": scenario.REPORT})
        out = run(ctx)
        self.assertIn("environment", out["hard_stop"])
        self.assertTrue(any(label.startswith("dedupe") for label, _ in ctx.calls))
        self.assertEqual(acted(ctx), [])
        self.assertEqual(out["findings"]["open"], ["R1"])
        self.assertEqual(ids(out["findings"]["raw"]), ["x"])
        self.assertEqual(out["per_journey"]["j2"], "blocked")
        self.assertIn("'x'", next(p for label, p in ctx.calls if label == "report"))

    def test_x71_blocked_revalidation_lane_keeps_new_findings(self):
        r2 = {"id": "R2", "affected": [{"journey": "j1", "steps": ["s2"]}]}
        blocked = {"state": "blocked", "steps": [], "findings": []}
        reg = {"id": "R1", "affected": [{"journey": "j1", "steps": ["s1"]}, {"journey": "j2", "steps": ["s1"]}]}
        new = {"state": "fail", "commit": SHA_B, "steps": [{"id": "s1", "state": "pass"}, {"id": "s2", "state": "fail"}],
               "findings": [{"id": "y"}]}
        calls = {"n": 0}

        def dd(_label, _prompt):
            calls["n"] += 1
            return dedupe(reg) if calls["n"] == 1 else dedupe(reg, r2)

        ctx = Ctx(self.two_lanes(), {"validate": FAILED, "dedupe": dd, "fix": FIXED, "land": {**LANDED, "commit": SHA_B},
                                     "revalidate": lambda label, _p: new if label.endswith(":j1") else blocked,
                                     "report": scenario.REPORT})
        out = run(ctx)
        self.assertIn("environment", out["hard_stop"])
        self.assertEqual(calls["n"], 2)
        self.assertEqual(out["findings"]["open"], ["R1", "R2"])
        self.assertEqual(ids(out["findings"]["gaps"]), ["R1", "R2"])
        self.assertIn("y", ids(out["findings"]["raw"]))

    def test_x71_failed_dedupe_keeps_raw_findings_and_is_retried(self):
        ctx = Ctx(args(), {"validate": FAILED, "dedupe": None, "revalidate": FAILED, "report": scenario.REPORT})
        out = run(ctx)
        self.assertIn("budget", out["hard_stop"])
        self.assertEqual(sum(1 for label, _ in ctx.calls if label.startswith("dedupe")), 4)
        self.assertIn("x", ids(out["findings"]["raw"]))
        self.assertIn("dedupe failed", " ".join(e["why"] for e in out["findings"]["errors"]))
        self.assertIn("'x'", next(p for label, p in ctx.calls if label == "report"))

    # X85: off-build findings trigger nothing; zero budget takes no action.

    def test_x85_finding_seen_only_on_another_build_after_land_triggers_nothing(self):
        on_a = {**FAILED, "steps": [{"id": "s2", "state": "fail"}], "findings": [{"id": "y"}]}
        r2 = {"id": "R2", "affected": [{"journey": "j1", "steps": ["s2"]}]}
        calls = {"n": 0}

        def dd(_label, _prompt):
            calls["n"] += 1
            return dedupe(R1) if calls["n"] == 1 else dedupe(R1, r2)

        ctx = Ctx(args(max_iter=1), {"validate": FAILED, "dedupe": dd, "fix": FIXED,
                                     "land": {**LANDED, "commit": SHA_B}, "revalidate": on_a,
                                     "report": scenario.REPORT})
        out = run(ctx)
        self.assertEqual(acted(ctx), ["fix:R1:1", "land:1", "revalidate:1:j1"])
        self.assertEqual(calls["n"], 1)
        self.assertEqual(ids(out["findings"]["stale"]), ["y"])
        self.assertNotIn("R2", out["findings"]["open"])

    def test_x85_first_round_finding_on_another_build_triggers_nothing(self):
        for result in ({**FAILED, "commit": SHA_B}, {k: v for k, v in FAILED.items() if k != "commit"}):
            ctx = Ctx(args(build_sha=SHA_A, max_iter=0), {"validate": result, "dedupe": dedupe(R1),
                                                          "report": scenario.REPORT})
            out = run(ctx)
            self.assertEqual(acted(ctx), [], result)
            self.assertFalse(any(label.startswith("dedupe") for label, _ in ctx.calls), result)
            self.assertEqual(ids(out["findings"]["stale"]), ["x"], result)

    def test_first_round_pins_build_sha(self):
        ctx = Ctx(args(build_sha=SHA_A), {"validate": PASSED, "dedupe": dedupe(), "report": scenario.REPORT})
        out = run(ctx)
        self.assertIn(SHA_A, next(p for label, p in ctx.calls if label.startswith("validate")))
        self.assertEqual(out["per_journey"], {"j1": "pass"})

    def test_bad_build_sha_is_rejected_before_dispatch(self):
        for bad in ("main", "abc", 7):
            ctx = Ctx(args(build_sha=bad), {})
            self.assertIn("build_sha", run(ctx)["error"], bad)
            self.assertEqual(ctx.calls, [], bad)

    def test_lanes_on_different_builds_trigger_nothing(self):
        ctx = Ctx(args(lanes=[{"profile": "web", "journeys": ["j1", "j2"]}]), {
            "validate": lambda label, _p: FAILED if label.endswith(":j1") else {**FAILED, "commit": SHA_B},
            "dedupe": dedupe(R1), "report": scenario.REPORT})
        out = run(ctx)
        self.assertEqual(acted(ctx), [])
        self.assertIn("build", out["hard_stop"])
        self.assertEqual(len(out["findings"]["stale"]), 2)

    def test_x85_zero_or_negative_budget_takes_no_action(self):
        for budget in (0, -1, "0"):
            ctx = Ctx(args(max_iter=budget), {"validate": FAILED, "dedupe": dedupe(R1), "fix": FIXED,
                                              "land": LANDED, "revalidate": PASSED, "report": scenario.REPORT})
            out = run(ctx)
            self.assertEqual(acted(ctx), [], budget)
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
        ctx = Ctx(a, {"validate": FAILED, "dedupe": dedupe(), "revalidate": FAILED, "report": scenario.REPORT})
        out = run(ctx)
        self.assertEqual(out["iterations"], 3)
        self.assertIn("budget 3", out["hard_stop"])

    # X99: sandbox builtins only; a defect that returns on a later build reopens.

    def test_x99_shipped_copies_use_only_sandbox_builtins_and_match(self):
        self.assertEqual(len(SHIPPED), 2)
        with open(SHIPPED[0], "rb") as a, open(SHIPPED[1], "rb") as b:
            self.assertEqual(a.read(), b.read())
        for path in SHIPPED:
            self.assertEqual(free_builtins(path) - SANDBOX_BUILTINS, set(), path)

    def test_x99_unpinned_build_is_taken_from_the_validators(self):
        ctx = Ctx(args(), {"validate": FAILED, "dedupe": once(R1), "fix": FIXED, "land": {**LANDED, "commit": SHA_B},
                           "revalidate": {**PASSED, "commit": SHA_B}, "report": scenario.REPORT})
        out = run(ctx)
        self.assertIsNone(out["hard_stop"])
        self.assertEqual(ids(out["findings"]["fixed"]), ["R1"])

    def test_x99_fixed_defect_seen_again_on_a_newer_build_is_reopened(self):
        out = run_scenario(scenario.x107(scenario.dedupe("R1")))
        f = out["findings"]
        self.assertEqual(ids(f["fixed"]), ["R2"])
        self.assertEqual(f["open"], ["R1"])
        self.assertEqual(f["reopened"], [{"id": "R1", "fixed_on": scenario.sha(1), "seen_on": scenario.sha(2)}])

    # X107: a failed final dedupe never leaves a returned defect fixed.

    def test_x107_failed_final_dedupe_leaves_nothing_fixed(self):
        for final in (None, {"raise": "dedupe crashed"}):
            out = run_scenario(scenario.x107(final))
            f = out["findings"]
            self.assertIn("budget", out["hard_stop"], final)
            self.assertEqual(f["fixed"], [], final)
            self.assertEqual(sorted(f["open"]), ["R1", "R2"], final)
            self.assertEqual(sorted(ids(f["gaps"])), ["R1", "R2"], final)
            self.assertIn("R1", ids(f["reopened"]), final)

    def test_x107_passing_recheck_alone_is_not_fixed(self):
        sc = scenario.x107(None)
        sc["exact"]["dedupe:1"] = None
        f = run_scenario(sc)["findings"]
        self.assertEqual(f["fixed"], [])
        self.assertIn("R1", ids(f["gaps"]))

    # X117: an unobserved recheck confirms nothing; a missing report fails the run.

    def test_x117_crashed_or_empty_recheck_confirms_nothing(self):
        for recheck in (None, {"raise": "validator crashed"}, {"timeout": "validator timed out"},
                        {"state": "pass", "commit": scenario.sha(2), "steps": [{"id": "sR2", "state": "pass"}]}):
            f = run_scenario(scenario.x117(recheck))["findings"]
            self.assertEqual(f["fixed"], [], recheck)
            self.assertEqual(sorted(f["open"]), ["R1", "R2"], recheck)
            self.assertEqual(sorted(ids(f["gaps"])), ["R1", "R2"], recheck)
            self.assertEqual(f["reopened"], [], recheck)

    def test_x117_observed_recheck_confirms_both(self):
        out = run_scenario(scenario.x117(scenario.run(2, {"sR1": "pass", "sR2": "pass"})))
        self.assertEqual(sorted(ids(out["findings"]["fixed"])), ["R1", "R2"])
        self.assertEqual(out["findings"]["open"], [])
        self.assertEqual(out["per_journey"], {"j1": "pass"})

    def test_x117_unwritten_report_fails_the_run(self):
        for report in (None, {"raise": "report crashed"}, {"timeout": "t"}, {}, {"path": "/j/r.md"},
                       {"path": "/j/r.md", "commit": "main"}):
            with self.assertRaisesRegex(RuntimeError, "report", msg=report):
                run_scenario(scenario.report_only(report))
        out = run_scenario(scenario.report_only(scenario.REPORT))
        self.assertEqual(out["findings"]["open"], ["R1"])
        self.assertEqual(out["report"], scenario.REPORT)

    def test_x117_unwritten_report_keeps_the_findings_in_the_error(self):
        with self.assertRaises(RuntimeError) as err:
            run_scenario(scenario.report_only(None))
        self.assertIn("R1", str(err.exception))

    # X122: a partial landing never passes the journey; an open finding and its step are retried.

    def test_x122_partial_landing_keeps_the_journey_and_r2_open(self):
        out = run_scenario(scenario.x122(partial=True, max_iter=1))
        f = out["findings"]
        self.assertEqual(out["per_journey"], {"j1": "fail"})
        self.assertEqual(ids(f["fixed"]), ["R1"])
        self.assertEqual(f["open"], ["R2"])
        self.assertEqual(ids(f["gaps"]), ["R2"])

    def test_x122_full_landing_control_passes(self):
        out = run_scenario(scenario.x122(partial=False, max_iter=1))
        self.assertEqual(out["per_journey"], {"j1": "pass"})
        self.assertEqual(sorted(ids(out["findings"]["fixed"])), ["R1", "R2"])
        self.assertIsNone(out["hard_stop"])

    def test_x122_open_finding_is_fixed_again_and_its_step_rerun(self):
        ctx = ScenarioCtx(scenario.x122(partial=True, max_iter=2))
        out = run(ctx)
        labels = [label for label, _ in ctx.calls]
        self.assertIn("fix:R2:2", labels)
        self.assertIn("revalidate:2:j1", labels)
        self.assertEqual(sorted(ids(out["findings"]["fixed"])), ["R1", "R2"])
        self.assertEqual(out["per_journey"], {"j1": "pass"})

    def test_x132_newly_linked_journey_must_pass_before_fixed(self):
        for early in (True, False):
            out = run_scenario(scenario.x132_linked(early))
            f = out["findings"]
            self.assertEqual(ids(f["fixed"]), [], early)
            self.assertEqual(f["open"], ["R1"], early)
            self.assertEqual(out["per_journey"], {"j1": "fail", "j2": "blocked"}, early)

    def test_x132_product_question_is_never_fixed_again(self):
        ctx = ScenarioCtx(scenario.x132_question(True))
        out = run(ctx)
        labels = [label for label, _ in ctx.calls]
        self.assertNotIn("fix:R1:2", labels)
        self.assertNotIn("land:2", labels)
        f = out["findings"]
        self.assertEqual(ids(f["fixed"]), [])
        self.assertEqual(ids(f["needs_human"]), ["R1"])
        self.assertEqual(f["product_questions"], ["R1"])
        self.assertEqual(f["open"], ["R1"])
        self.assertEqual(out["per_journey"], {"j1": "fail"})
        self.assertIsNone(out["hard_stop"])

    def test_x132_regression_control_is_fixed_again(self):
        ctx = ScenarioCtx(scenario.x132_question(False))
        out = run(ctx)
        labels = [label for label, _ in ctx.calls]
        self.assertIn("fix:R1:2", labels)
        self.assertIn("land:2", labels)
        self.assertEqual(ids(out["findings"]["fixed"]), ["R1"])
        self.assertEqual(out["findings"]["needs_human"], [])
        self.assertEqual(out["per_journey"], {"j1": "pass"})

    # Property over the whole workflow: random replies with injected crashes and timeouts.

    def test_random_step_failures_never_leave_a_wrong_state(self):
        def real(reply):
            return isinstance(reply, dict) and "raise" not in reply and "timeout" not in reply

        for seed in range(400):
            sc = scenario.random_scenario(seed)
            ctx = ScenarioCtx(sc)
            written = real_report(sc["exact"]["report"])
            try:
                out = run(ctx)
            except RuntimeError as exc:
                self.assertIn("report", str(exc), seed)
                self.assertFalse(written, seed)
                continue
            self.assertTrue(written, seed)
            f = out["findings"]
            fixed = ids(f["fixed"])
            labels = [label for label, _ in ctx.calls]
            replies = [(label, sc["exact"].get(label)) for label in labels]
            known, asked = set(), {}
            for k, (label, reply) in enumerate(replies):
                if label.startswith("dedupe") and real(reply) and isinstance(reply.get("regressions"), list):
                    known |= set(ids(reply["regressions"]))
                    for q in reply.get("product_questions") or []:
                        asked.setdefault(q, k)
            self.assertEqual(set(fixed) | set(f["open"]), known | set(asked), seed)
            self.assertFalse(set(fixed) & set(f["open"]), seed)
            # A product question is never fixed, landed or reported fixed after it was asked.
            self.assertFalse(set(fixed) & set(asked), seed)
            self.assertEqual(sorted(ids(f["needs_human"])), sorted(asked), seed)
            for q, k in asked.items():
                self.assertFalse(any(label.startswith(f"fix:{q}:") for label, _ in replies[k:]), (seed, q))
            if out["hard_stop"]:
                self.assertTrue(set(f["open"]) <= set(ids(f["gaps"])) | set(ids(f["needs_human"])), seed)
            final = out["build"]
            runs = [r for label, r in replies if label.startswith(("validate", "revalidate")) and real(r)
                    and r.get("commit") == final]
            for i in fixed:
                states = [st["state"] for r in runs for st in r["steps"] if st["id"] == "s" + i]
                self.assertEqual(states[-1:], ["pass"], (seed, i))
                # The last call on the final build that ran before the end is a successful dedupe.
                last_run = max(k for k, (label, r) in enumerate(replies) if label.startswith(
                    ("validate", "revalidate")) and real(r) and r.get("commit") == final)
                self.assertTrue(any(label.startswith("dedupe") and real(r) for label, r in replies[last_run:]),
                                (seed, labels))
            if out["per_journey"]["j1"] == "pass":
                self.assertEqual(f["open"], [], seed)
                self.assertTrue(runs, seed)

    # Crew/pi parity: Crew's own WorkflowRunner and the stub agree on each shipped copy.

    def test_crew_runner_and_stub_agree(self):
        py = crew_python()
        if not py:
            self.skipTest("Kiro Crew's Python is not installed; set KIROCREW_PYTHON")
        cases = [scenario.x107(None), scenario.x107({"raise": "x"}), scenario.x107(scenario.dedupe("R1"))]
        cases += [scenario.x117(None), scenario.x117({"raise": "x"}), scenario.x117({"timeout": "t"})]
        cases += [scenario.x122(True, 1), scenario.x122(False, 1), scenario.x122(True, 2)]
        cases += [scenario.x132_linked(True), scenario.x132_linked(False)]
        cases += [scenario.x132_question(True), scenario.x132_question(False)]
        cases += [scenario.x140({"S2": "pass"}), scenario.x140({"S1": "skipped", "S2": "pass"}),
                  scenario.x140({"S2": "skipped"})]
        cases += [scenario.x153(q) for q in X153_QUESTIONS] + [scenario.x153("Q1", both=False)]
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
                for key in ("fixed", "open", "reopened", "gaps", "errors", "needs_human"):
                    self.assertEqual(crew["result"]["findings"][key], stub["findings"][key], (path, n, key))
                for key in ("per_journey", "hard_stop", "build", "iterations"):
                    self.assertEqual(crew["result"][key], stub[key], (path, n, key))

    def test_x153_question_fails_only_its_journey(self):
        # GPT round 11 (X153): j1's product question Q1 fails j1 alone; j2 keeps the pass it has run alone.
        for path in SHIPPED:
            alone = asyncio.run(load_from(path)(ScenarioCtx(scenario.x153("Q1", both=False))))
            self.assertEqual(alone["per_journey"], {"j2": "pass"}, path)
            for q in X153_QUESTIONS:
                out = asyncio.run(load_from(path)(ScenarioCtx(scenario.x153(q))))
                self.assertEqual(out["per_journey"], {"j1": "fail", "j2": "pass"}, (path, q))
                self.assertEqual(ids(out["findings"]["needs_human"]), ["Q1"], (path, q))
                self.assertEqual(out["findings"]["product_questions"], ["Q1"], (path, q))

    def test_x153_crew_runner_question_fails_only_its_journey(self):
        py = crew_python()
        if not py:
            self.skipTest("Kiro Crew's Python is not installed; set KIROCREW_PYTHON")
        for path in SHIPPED:
            crew = run_crew(py, path, scenario.x153("Q1", both=False))
            self.assertTrue(crew["ok"], (path, crew))
            self.assertEqual(crew["result"]["per_journey"], {"j2": "pass"}, path)
            for q in X153_QUESTIONS:
                crew = run_crew(py, path, scenario.x153(q))
                self.assertTrue(crew["ok"], (path, q, crew))
                self.assertEqual(crew["result"]["per_journey"], {"j1": "fail", "j2": "pass"}, (path, q))
                self.assertEqual(ids(crew["result"]["findings"]["needs_human"]), ["Q1"], (path, q))

    def test_x150_crew_runner_smoke_skip_passes_without_recheck(self):
        py = crew_python()
        if not py:
            self.skipTest("Kiro Crew's Python is not installed; set KIROCREW_PYTHON")
        for path in SHIPPED:
            for steps in ({"S2": "pass"}, {"S1": "skipped", "S2": "pass"}):
                for fix_loop in ("report-only", "dispatch-coder"):
                    crew = run_crew(py, path, scenario.x150("smoke", steps, fix_loop))
                    self.assertTrue(crew["ok"], (path, steps, fix_loop, crew))
                    self.assertEqual(crew["result"]["per_journey"], {"j1": "pass"}, (path, steps, fix_loop))
                    self.assertEqual(crew["result"]["iterations"], 0, (path, steps, fix_loop))

    def test_x140_crew_runner_keeps_the_scoped_pass(self):
        py = crew_python()
        if not py:
            self.skipTest("Kiro Crew's Python is not installed; set KIROCREW_PYTHON")
        rows = [({"S2": "pass"}, "pass"), ({"S1": "skipped", "S2": "pass"}, "pass"), ({"S2": "skipped"}, "unverified")]
        for path in SHIPPED:
            for steps, want in rows:
                crew = run_crew(py, path, scenario.x140(steps))
                self.assertTrue(crew["ok"], (path, steps, crew))
                self.assertEqual(crew["result"]["per_journey"], {"j1": want}, (path, steps))


if __name__ == "__main__":
    unittest.main()
