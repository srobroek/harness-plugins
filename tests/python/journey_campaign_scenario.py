"""Data-only journey-campaign scenarios, shared by the stub-ctx tests and the Crew runner driver.

A scenario maps agent labels to answers, so a run's replies do not depend on call order:
Crew's ctx.parallel runs tasks concurrently and the stub runs them in sequence.
An answer {"raise": msg} makes the agent call raise, {"timeout": msg} makes it time out,
and None makes it return nothing. Labels: validate:<journey>, dedupe:<pass>, fix:<id>:<pass>,
land:<pass>, revalidate:<pass>:<journey>, report.
"""

import random

POOL = ["R1", "R2", "R3"]


def answer(scenario, label):
    """The scripted answer for label: an exact key, else the longest matching prefix."""
    exact = scenario.get("exact") or {}
    if label in exact:
        value = exact[label]
    else:
        hits = [p for p in (scenario.get("prefix") or {}) if label.startswith(p)]
        if not hits:
            raise AssertionError(f"unexpected agent call {label}")
        value = scenario["prefix"][max(hits, key=len)]
    if isinstance(value, dict) and "raise" in value:
        raise RuntimeError(value["raise"])
    if isinstance(value, dict) and "timeout" in value:
        raise TimeoutError(value["timeout"])
    return value


def sha(k):
    return f"{k + 1:040x}"


REPORT = {"path": "/j/r.md", "commit": "e" * 40}
FIX = {"branch": "b", "gates": "pass", "commit": "c" * 40}


def reg(i):
    return {"id": i, "affected": [{"journey": "j1", "steps": [f"s{i}"]}]}


def dedupe(*ids):
    return {"regressions": [reg(i) for i in ids], "product_questions": [], "environment_spike": False}


def run(k, steps, findings=()):
    """A validator reply on build sha(k): steps maps step id -> state."""
    return {"state": "fail" if "fail" in steps.values() else "pass", "commit": sha(k),
            "findings": [{"id": f} for f in findings], "steps": [{"id": s, "state": v} for s, v in steps.items()]}


def landed(k, *ids):
    return {"landed": list(ids), "not_landed": [i for i in POOL if i not in ids], "gates": "pass",
            "commit": sha(k)}


def args(**over):
    a = {
        "pkg_root": "/pkg", "journeys_dir": "/j", "repo_dir": "/repo", "report_path": "/j/r.md",
        "lanes": [{"profile": "web", "journeys": ["j1"]}], "fix_loop": "dispatch-coder",
        "coder_md": "/coder.md", "land_branch": "integration", "max_iter": 3,
    }
    a.update(over)
    return a


def random_scenario(seed, fail_rate=0.25):
    """Random sightings, recheck results and step failures (None, a raise or a timeout) for every step."""
    rng = random.Random(seed)

    def maybe(value):
        roll = rng.random()
        if roll < fail_rate / 3:
            return None
        if roll < fail_rate * 2 / 3:
            return {"raise": "injected crash"}
        if roll < fail_rate:
            return {"timeout": "injected timeout"}
        return value

    exact = {"validate:j1": maybe(run(0, {f"s{i}": "fail" for i in POOL}, ["x"])), "report": maybe(REPORT)}
    prefix = {}
    for k in range(6):
        ids = sorted(rng.sample(POOL, rng.randint(0, len(POOL))))
        exact[f"dedupe:{k}"] = maybe(dedupe(*ids))
        if isinstance(exact[f"dedupe:{k}"], dict) and "regressions" in exact[f"dedupe:{k}"] and rng.random() < 0.15:
            # Sometimes a finding is re-triaged as a product question.
            exact[f"dedupe:{k}"]["product_questions"] = [rng.choice(POOL)]
        exact[f"land:{k + 1}"] = maybe(landed(k + 1, *[i for i in POOL if rng.random() < 0.7]))
        seen = [i for i in POOL if rng.random() < 0.3]
        steps = {f"s{i}": rng.choice(["pass", "fail"]) for i in POOL if rng.random() < 0.85}
        exact[f"revalidate:{k + 1}:j1"] = maybe(run(k + 1, steps, seen))
        for i in POOL:
            exact[f"fix:{i}:{k + 1}"] = maybe(FIX)
    return {"args": args(max_iter=rng.randint(0, 4)), "exact": exact, "prefix": prefix}


def x107(final_dedupe):
    """GPT round 5 (X107): R1 fixed on B, R2 lands on C, C shows R1 failing; only the final dedupe varies."""
    return {
        "args": args(max_iter=2),
        "exact": {
            "validate:j1": run(0, {"sR1": "fail"}, ["R1"]),
            "dedupe:0": dedupe("R1"),
            "fix:R1:1": FIX,
            "land:1": landed(1, "R1"),
            "revalidate:1:j1": run(1, {"sR1": "pass"}),
            "dedupe:1": dedupe("R2"),
            "fix:R2:2": FIX,
            "land:2": landed(2, "R2"),
            "revalidate:2:j1": run(2, {"sR1": "fail", "sR2": "pass"}, ["R1"]),
            "dedupe:2": final_dedupe,
            "report": REPORT,
        },
    }


def x117(recheck):
    """GPT round 6 (X117): R1 fixed on B, R2 lands on C, and C's recheck crashes, times out or gives no rows."""
    sc = x107(dedupe())
    sc["exact"]["revalidate:2:j1"] = recheck
    return sc


def x122(partial, max_iter=1):
    """GPT round 7 (X122): R1 and R2 break two steps of j1; both fixes pass; the landing takes R2 or not."""
    ids = ("R1",) if partial else ("R1", "R2")
    steps = {"sR1": "pass"} if partial else {"sR1": "pass", "sR2": "pass"}
    return {
        "args": args(max_iter=max_iter),
        "exact": {
            "validate:j1": run(0, {"sR1": "fail", "sR2": "fail"}, ["R1", "R2"]),
            "dedupe:0": dedupe("R1", "R2"),
            "fix:R1:1": FIX, "fix:R2:1": FIX,
            "land:1": landed(1, *ids),
            # The recheck reports only the steps it ran: on a partial landing, R1's step alone.
            "revalidate:1:j1": run(1, steps),
            "dedupe:1": dedupe(),
            # A retry of R2 on the next pass lands it and reruns the whole journey on the new build.
            "fix:R2:2": FIX,
            "land:2": landed(2, "R2"),
            "revalidate:2:j1": run(2, {"sR1": "pass", "sR2": "pass"}),
            "dedupe:2": dedupe(),
            "report": REPORT,
        },
    }


def lanes2():
    return [{"profile": "web", "journeys": ["j1", "j2"]}]


def x132_linked(early):
    """GPT round 8 (X132) case 1: R1 is linked to j2 on A or only on B; its next fix lands on C; j2 is blocked on C."""
    both = {"id": "R1", "affected": [{"journey": "j1", "steps": ["sR1"]}, {"journey": "j2", "steps": ["sR1"]}]}
    first = both if early else reg("R1")
    return {
        "args": args(lanes=lanes2(), max_iter=3),
        "exact": {
            "validate:j1": run(0, {"sR1": "fail"}, ["R1"]),
            "validate:j2": run(0, {"sR1": "fail"}, ["R1"]),
            "dedupe:0": {"regressions": [first], "product_questions": [], "environment_spike": False},
            "fix:R1:1": FIX,
            "land:1": landed(1, "R1"),
            "revalidate:1:j1": run(1, {"sR1": "fail"}, ["R1"]),
            "revalidate:1:j2": run(1, {"sR1": "fail"}, ["R1"]),
            "dedupe:1": {"regressions": [both], "product_questions": [], "environment_spike": False},
            "fix:R1:2": FIX,
            "land:2": landed(2, "R1"),
            "revalidate:2:j1": run(2, {"sR1": "pass"}),
            "revalidate:2:j2": {"state": "blocked", "commit": sha(2), "steps": [], "findings": []},
            "dedupe:2": dedupe(),
            "report": REPORT,
        },
    }


def x132_question(question):
    """GPT round 8 (X132) case 2: R1's first fix fails its recheck; the next dedupe re-triages it or not."""
    again = ({"regressions": [], "product_questions": ["R1"], "environment_spike": False} if question
             else dedupe("R1"))
    return {
        "args": args(max_iter=3),
        "exact": {
            "validate:j1": run(0, {"sR1": "fail"}, ["R1"]),
            "dedupe:0": dedupe("R1"),
            "fix:R1:1": FIX,
            "land:1": landed(1, "R1"),
            "revalidate:1:j1": run(1, {"sR1": "fail"}, ["R1"]),
            "dedupe:1": again,
            "fix:R1:2": FIX,
            "land:2": landed(2, "R1"),
            "revalidate:2:j1": run(2, {"sR1": "pass"}),
            "dedupe:2": dedupe(),
            "report": REPORT,
        },
    }


def report_only(report):
    """GPT round 6 (X117): one open R1 in a report-only run; only the report agent's reply varies."""
    return {
        "args": args(fix_loop="report-only"),
        "exact": {
            "validate:j1": run(0, {"sR1": "fail"}, ["R1"]),
            "dedupe:0": dedupe("R1"),
            "report": report,
        },
    }


def x140(steps):
    """GPT round 9 (X140): a report-only changed-only(S2) run; only the steps the validator lists vary."""
    return {
        "args": args(fix_loop="report-only", lanes=[{"profile": "web", "journeys": [
            {"path": "j1", "mode": "changed-only(S2)"}]}]),
        "exact": {
            "validate:j1": run(0, steps),
            "dedupe:0": dedupe(),
            "report": REPORT,
        },
    }


def x150(mode, steps, fix_loop="report-only"):
    """GPT round 10 (X147): one run in mode; only the steps the validator lists and the fix loop vary."""
    return {
        "args": args(fix_loop=fix_loop, lanes=[{"profile": "web", "journeys": [{"path": "j1", "mode": mode}]}]),
        "exact": {
            "validate:j1": run(0, steps),
            "dedupe:0": dedupe(),
            "report": REPORT,
        },
        "prefix": {"revalidate": run(0, steps), "dedupe": dedupe()},
    }


def x153(question, both=True):
    """GPT round 11 (X153): j1 fails S1 and raises product question Q1; j2 passes S2. Only the dedupe's question
    form varies: a bare id, or an object naming j1. Q1 must fail j1 alone and leave j2's pass."""
    exact = {
        "validate:j2": run(0, {"S2": "pass"}),
        "dedupe:0": {"regressions": [], "product_questions": [question] if both else [], "environment_spike": False},
        "report": REPORT,
    }
    journeys = ["j2"]
    if both:
        exact["validate:j1"] = run(0, {"S1": "fail"}, ["Q1"])
        journeys = ["j1", "j2"]
    return {"args": args(fix_loop="report-only", lanes=[{"profile": "web", "journeys": journeys}]), "exact": exact}
