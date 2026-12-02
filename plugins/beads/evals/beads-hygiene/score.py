#!/usr/bin/env python3
"""Score a beads-hygiene run directory against answer-key.json.

    python3 score.py RUN_DIR [--scope default] [--export-before F --export-after F]

Run `hygiene.py merge` first: judgment is scored on proposed.json, the ops that
would actually render. Script-decided recall must be 100%. For judgment, a key
`confirm` counts as a true positive only when the merged finding is confirmed
and every `op_check` field matches its op (a list value means any of). A key `reject` that the auditor confirmed is a false positive.
`either` candidates are not scored. A verdict of `uncertain` counts as not
confirmed.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent


def op_matches(op: dict | None, check: dict | None) -> bool:
    if not check:
        return True
    if not isinstance(op, dict):
        return False
    return all(str(op.get(k)) in [str(x) for x in v] if isinstance(v, list) else str(op.get(k)) == str(v) for k, v in check.items())


def load(path: Path) -> dict:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        sys.exit(f"{path}: {error} (run scan and merge first)")


def score(run_dir: Path, scope: str) -> dict:
    key = load(HERE / "answer-key.json")["scopes"][scope]
    cand = load(run_dir / "candidates.json")
    decided = {c["fid"] for d in cand["lenses"].values() for c in d["candidates"] if c["decided"]}
    proposal = load(run_dir / "proposed.json")
    by_fid = {f["fid"]: f for f in proposal["findings"]}
    parse_errors = [e for e in proposal.get("errors", []) if "no findings JSON" in e]
    per_lens: dict[str, dict[str, int]] = {}
    misses: list[str] = []
    for fid, expect in key["judgment"].items():
        if expect["verdict"] == "either":
            continue
        lens = fid.split(":")[0]
        row = per_lens.setdefault(lens, {"tp": 0, "fp": 0, "fn": 0, "tn": 0})
        got = by_fid.get(fid, {})
        confirmed = got.get("verdict") == "confirm"
        if expect["verdict"] == "confirm":
            if confirmed and op_matches(got.get("op"), expect.get("op_check")):
                row["tp"] += 1
            else:
                row["fn"] += 1
                misses.append(f"FN {fid}: got {got.get('verdict')} op={json.dumps(got.get('op'))}")
        elif confirmed:
            row["fp"] += 1
            misses.append(f"FP {fid}: {got.get('evidence', '')[:120]}")
        else:
            row["tn"] += 1
    tp = sum(r["tp"] for r in per_lens.values())
    fp = sum(r["fp"] for r in per_lens.values())
    fn = sum(r["fn"] for r in per_lens.values())
    spec_text = json.dumps([f for f in proposal["findings"] if f["lens"] == "spec"])
    spec_hits = {m: (m in spec_text) for m in key.get("spec_mentions", [])}
    missing_files = [p for p in {s.get("findings_file") for s in cand.get("spawn", [])} if p and not (run_dir / p).exists()]
    expected_decided = set(key["decided"])
    return {
        "decided_recall": len(decided & expected_decided) / len(expected_decided) if expected_decided else 1.0,
        "decided_missing": sorted(expected_decided - decided),
        "decided_extra": sorted(decided - expected_decided),
        "judgment_recall": tp / (tp + fn) if tp + fn else 1.0,
        "judgment_precision": tp / (tp + fp) if tp + fp else 1.0,
        "per_lens": per_lens,
        "spec_mentions": spec_hits,
        "unanswered": sorted(proposal["unjudged"]),
        "missing_findings_files": missing_files,
        "parse_errors": parse_errors,
        "misses": misses,
        "merge_errors": proposal.get("errors", []),
    }


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("run_dir")
    parser.add_argument("--scope", default="default")
    parser.add_argument("--export-before")
    parser.add_argument("--export-after")
    args = parser.parse_args()
    result = score(Path(args.run_dir), args.scope)
    if args.export_before and args.export_after:
        result["ledger_unchanged"] = Path(args.export_before).read_bytes() == Path(args.export_after).read_bytes()
    result["pass"] = (
        result["decided_recall"] == 1.0
        and result["judgment_recall"] >= 0.80
        and result["judgment_precision"] >= 0.85
        and result.get("ledger_unchanged", True)
        and not result["parse_errors"]
    )
    print(json.dumps(result, indent=1))
    return 0 if result["pass"] else 1


if __name__ == "__main__":
    sys.exit(main())
