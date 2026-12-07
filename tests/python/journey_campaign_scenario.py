"""Data-only journey-campaign scenarios, shared by the stub-ctx tests and the Crew runner driver.

A scenario maps agent labels to answers, so a run's replies do not depend on call order:
Crew's ctx.parallel runs tasks concurrently and the stub runs them in sequence.
An answer {"raise": msg} makes the agent call raise, {"timeout": msg} makes it time out,
and None makes it return nothing.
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

def reg(i):
    return {"id": i, "affected": [{"journey": "j1", "steps": [f"s{i}"]}]}


def dedupe(*ids):
    return {"regressions": [reg(i) for i in ids], "product_questions": [], "environment_spike": False}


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

    exact = {"validate:j1": maybe({"state": "fail", "commit": sha(0), "findings": [{"id": "x"}],
                                   "steps": [{"id": f"s{i}", "state": "fail"} for i in POOL]}),
             "report": maybe(REPORT)}
    for i in POOL:
        exact[f"fix:{i}"] = maybe({"branch": f"b{i}", "gates": "pass", "commit": "c" * 40})
    for k in range(6):
        ids = sorted(rng.sample(POOL, rng.randint(0, len(POOL))))
        exact[f"dedupe:{k}"] = maybe(dedupe(*ids))
        exact[f"land:{k + 1}"] = maybe({"landed": list(POOL), "not_landed": [], "gates": "pass",
                                        "commit": sha(k + 1)})
        seen = [{"id": i} for i in POOL if rng.random() < 0.3]
        exact[f"revalidate:{k + 1}:j1"] = maybe({
            "state": "fail", "commit": sha(k + 1), "findings": seen,
            "steps": [{"id": f"s{i}", "state": rng.choice(["pass", "fail"])} for i in POOL]})
    return {"args": args(max_iter=rng.randint(0, 4)), "exact": exact}


def x107(final_dedupe):
    """GPT round 5 (X107): R1 fixed on B, R2 lands on C, C shows R1 failing; only the final dedupe varies."""
    return {
        "args": args(),
        "exact": {
            "validate:j1": {"state": "fail", "commit": sha(0), "findings": [{"id": "R1"}],
                            "steps": [{"id": "sR1", "state": "fail"}]},
            "dedupe:0": dedupe("R1"),
            "fix:R1": {"branch": "b1", "gates": "pass", "commit": "c" * 40},
            "land:1": {"landed": ["R1"], "not_landed": [], "gates": "pass", "commit": sha(1)},
            "revalidate:1:j1": {"state": "pass", "commit": sha(1), "findings": [],
                                "steps": [{"id": "sR1", "state": "pass"}]},
            "dedupe:1": dedupe("R2"),
            "fix:R2": {"branch": "b2", "gates": "pass", "commit": "d" * 40},
            "land:2": {"landed": ["R2"], "not_landed": [], "gates": "pass", "commit": sha(2)},
            "revalidate:2:j1": {"state": "fail", "commit": sha(2), "findings": [{"id": "R1"}],
                                "steps": [{"id": "sR1", "state": "fail"}, {"id": "sR2", "state": "pass"}]},
            "dedupe:2": final_dedupe,
            "report": REPORT,
        },
    }


def x117(recheck):
    """GPT round 6 (X117): R1 fixed on B, R2 lands on C, and C's recheck crashes, times out or gives no rows."""
    sc = x107(dedupe())
    sc["exact"]["revalidate:2:j1"] = recheck
    return sc


def report_only(report):
    """GPT round 6 (X117): one open R1 in a report-only run; only the report agent's reply varies."""
    return {
        "args": args(fix_loop="report-only"),
        "exact": {
            "validate:j1": {"state": "fail", "commit": sha(0), "findings": [{"id": "R1"}],
                            "steps": [{"id": "sR1", "state": "fail"}]},
            "dedupe:0": dedupe("R1"),
            "report": report,
        },
    }
