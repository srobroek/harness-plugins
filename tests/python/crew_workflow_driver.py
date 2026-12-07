"""Runs one journey-campaign scenario through Kiro Crew's own WorkflowRunner and prints the result.

Run with the Python that ships with Kiro Crew (it imports kiro_crew):
    <crew python> crew_workflow_driver.py < {"src": <path>, "scenario": {...}}
"""

import asyncio
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from journey_campaign_scenario import answer  # noqa: E402
from kiro_crew.workflows.runner import WorkflowRunner  # noqa: E402


def main():
    req = json.load(sys.stdin)
    scenario = req["scenario"]
    with open(req["src"], encoding="utf-8") as fh:
        source = fh.read()

    async def agent_fn(_prompt, opts):
        return answer(scenario, opts.get("label") or "")

    runner = WorkflowRunner(agent_fn=agent_fn, audit=lambda *_a, **_k: None, timeout_secs=120)
    res = asyncio.run(runner.run(source, run_id="parity", now="2026-01-01T00:00:00Z", args=scenario["args"]))
    json.dump({"ok": res.ok, "error": res.error, "result": res.result}, sys.stdout, default=str)


if __name__ == "__main__":
    main()
