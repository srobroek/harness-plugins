"""Split -> DELIVER fixture: run the code-challenge workflow on a mixed KEEP/DROP split and write
report.json and decisions.jsonl the way DELIVER does (references/decide.md), one row and one
decisions line per decided part, under the ids the findings table holds.

Usage: python3 code_challenge_deliver_run.py <run_dir>. Prints the report ids as JSON. The bun test
plugins/code-challenge/opencode/src/validate.test.ts runs it and passes the directory to
challenge_validate, so a table id the schemas reject fails there.
"""

import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import test_code_challenge_workflow as t  # noqa: E402

RUN_ID = "20261207-230700-split"
CACHE, INDEX, RETRY = "Remove the cache", "Remove the index", "Remove the retry"
STATUS = {"KEEP": "deferred", "DOWNGRADE": "deferred", "DROP": "dropped"}


def part(fid, proposal, value):
    return {"finding_id": fid, "verdict": value, "rationale": "cited", "proposal": proposal}


def mixed_run():
    """F1 split three ways (KEEP, DROP, KEEP), F2 dropped whole, F3 never answered."""
    found = [{"id": f"F{i}", "lens": "scope", "impact": "high"} for i in (1, 2, 3)]
    reply = [
        t.split_item("F1", [CACHE, INDEX, RETRY]),
        part("F1.1", CACHE, "KEEP"),
        part("F1.2", INDEX, "DROP"),
        part("F1.3", RETRY, "KEEP"),
        {"finding_id": "F2", "verdict": "DROP", "rationale": "cited"},
    ]
    ctx = t.Ctx(t.args(), dict(t.answers({"verdicts": reply}), merge={"findings": found}))
    out = t.run(ctx)
    return t.sent_verdicts(ctx), t.out_unrefuted(out), out["gaps"]


def deliver(verdicts, unrefuted, gaps):
    def row(fid, status, refute=None):
        r = {
            "id": fid, "lens": "scope", "title": f"finding {fid}",
            "location": {"path": "src/a.py", "line": 1}, "claim": "a claim",
            "evidence": {"tier": "hypothesis", "detail": "src/a.py:1"},
            "impact": "high", "blast_radius": "low", "test_protection": "not-applicable",
            "status": status,
        }
        if refute:
            r["refute"] = refute
        return r

    rows = [row(v["finding_id"], STATUS[v["verdict"]], {"verdict": v["verdict"], "rationale": v["rationale"]})
            for v in verdicts]
    rows += [row(fid, "deferred") for fid in unrefuted]
    count = {s: len([r for r in rows if r["status"] == s]) for s in ("accepted", "deferred", "rejected", "dropped")}
    report = {
        "run_id": RUN_ID, "target": "src/", "depth": "standard", "mode": "autonomous",
        "created": "2026-12-07T23:07:00Z", "lenses": ["scope"],
        "summary": {"found": len(rows), **count}, "findings": rows, "gaps": list(gaps),
    }

    def line(phase, kind, fid, choice, reason):
        return {"ts": "2026-12-07T23:07:00Z", "run_id": RUN_ID, "phase": phase, "kind": kind,
                "subject": f"finding {fid}", "choice": choice, "reason": reason, "by": "autonomous-rule",
                "finding_id": fid}

    lines = [line("DECIDE", "decision", v["finding_id"], STATUS[v["verdict"]], f"REFUTE {v['verdict']}")
             for v in verdicts]
    lines += [line("REFUTE", "blocker", fid, "unrefuted", "no verdict after one retry") for fid in unrefuted]
    return report, lines


def main(run_dir):
    report, lines = deliver(*mixed_run())
    with open(os.path.join(run_dir, "report.json"), "w", encoding="utf-8") as fh:
        json.dump(report, fh)
    with open(os.path.join(run_dir, "decisions.jsonl"), "w", encoding="utf-8") as fh:
        fh.writelines(json.dumps(x) + "\n" for x in lines)
    print(json.dumps({"report": [r["id"] for r in report["findings"]], "decisions": [x["finding_id"] for x in lines]}))


if __name__ == "__main__":
    main(sys.argv[1])
