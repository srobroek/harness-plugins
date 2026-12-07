META = {
    "name": "journey-campaign",
    "description": "Journey-driven campaign: validate per lane, dedupe, fix, land and re-validate until green or a hard stop",
    "phases": [
        {"title": "Validate"},
        {"title": "Dedupe"},
        {"title": "Fix"},
        {"title": "Land"},
        {"title": "Revalidate"},
        {"title": "Report"},
    ],
}

# The autonomous middle of the journey-campaign skill (journey-driven mode only).
# The skill keeps mode selection, the plan announcement, product-question decisions,
# coverage proposals and draft -> active promotion; it starts this run with
# workflow_run(source=<this file>, args={...}). No step asks a person.

STEP = {"type": "object", "properties": {"id": {"type": "string"}, "state": {"type": "string"}}}

RESULT = {
    "type": "object",
    "properties": {
        "journey": {"type": "string"},
        "state": {"type": "string"},
        "commit": {"type": "string"},
        "run_file": {"type": "string"},
        "steps": {"type": "array", "items": STEP},
        "amendments": {"type": "array"},
        "findings": {"type": "array", "items": {"type": "object"}},
    },
    "required": ["state", "steps", "findings"],
}

DEDUPE = {
    "type": "object",
    "properties": {
        "regressions": {"type": "array", "items": {"type": "object"}},
        "product_questions": {"type": "array", "items": {"type": "string"}},
        "environment_spike": {"type": "boolean"},
        "tracker_ids": {"type": "array", "items": {"type": "string"}},
        "commit": {"type": "string"},
    },
    "required": ["regressions", "product_questions", "environment_spike"],
}

FIX = {
    "type": "object",
    "properties": {
        "branch": {"type": "string"},
        "commit": {"type": "string"},
        "gates": {"type": "string"},
        "summary": {"type": "string"},
    },
    "required": ["branch", "gates"],
}

LAND = {
    "type": "object",
    "properties": {
        "landed": {"type": "array", "items": {"type": "string"}},
        "not_landed": {"type": "array", "items": {"type": "string"}},
        "gates": {"type": "string"},
    },
    "required": ["landed", "not_landed", "gates"],
}


def _journey_entry(entry, default_mode):
    if isinstance(entry, dict):
        return str(entry.get("path") or ""), str(entry.get("mode") or default_mode)
    return str(entry), default_mode


def _all_blocked(results):
    return len(results) > 0 and all((r or {}).get("state") == "blocked" for r in results)


async def workflow(ctx):
    a = ctx.args if isinstance(ctx.args, dict) else {}
    root = str(a.get("pkg_root") or "")
    jd = str(a.get("journeys_dir") or "")
    repo = a.get("repo_dir")
    lanes = a.get("lanes") or []
    m = a.get("models") or {}
    fix_loop = str(a.get("fix_loop") or "dispatch-coder")
    max_iter = int(a.get("max_iter") or 3)
    default_mode = str(a.get("mode") or "full")
    coder_md = str(a.get("coder_md") or "")
    report_path = str(a.get("report_path") or "")

    missing = [k for k in ("pkg_root", "journeys_dir", "repo_dir", "lanes", "report_path") if not a.get(k)]
    if missing:
        return {"error": f"missing args: {missing}"}
    if fix_loop == "fix-direct":
        return {"error": "fix-direct needs the lead's own context; run it from the skill, not this workflow"}
    if fix_loop not in ("report-only", "dispatch-coder"):
        return {"error": f"unknown fix_loop {fix_loop}"}
    if fix_loop == "dispatch-coder" and not coder_md:
        return {"error": "dispatch-coder needs args.coder_md, the coder agent's .md path"}

    skill = f"{root}/skills/journey-campaign/SKILL.md"
    convention = a.get("commit_convention") or "journey-verify's convention"
    validator = (
        f"Act as the agent defined in {root}/agents/journey-validator.md. Read it first and follow it, "
        f"then follow {root}/skills/journey-verify/SKILL.md end to end. Read {jd}/FORMAT.md and {jd}/README.md "
        "before you start; FORMAT.md is normative. Write your run file; do not touch TRACKER.md, INDEX.md "
        "or commit: the coordinator owns those.\n"
    )
    exclusive_of = {}
    profile_of = {}
    for lane in lanes:
        exclusive_of[str(lane.get("profile"))] = bool(lane.get("exclusive"))
        for entry in lane.get("journeys") or []:
            path, _ = _journey_entry(entry, default_mode)
            profile_of[path] = str(lane.get("profile"))

    async def validate(path, mode, profile, label):
        r = await ctx.agent(
            validator + f"Journey {path}; journeys dir {jd}; mode {mode}; interface profile {profile}. "
            "Return per-step results (id, state), amendments, findings (with journey, step, expected, observed, "
            "evidence, triage, severity) and the run file path.",
            label=label, model=m.get("strong"), cwd=repo, schema=RESULT,
        )
        if not r:
            return {"journey": path, "state": "blocked", "steps": [], "findings": [], "error": "validator failed"}
        return {**r, "journey": path, "profile": profile}

    def lane_thunk(profile, exclusive, jobs, tag):
        # jobs: [(path, mode)]. An exclusive profile is one serial lane (one app instance).
        async def run():
            if exclusive:
                out = []
                for path, mode in jobs:
                    out.append(await validate(path, mode, profile, f"{tag}:{path}"))
                return out
            return await ctx.parallel(
                [(lambda p=p, md=md: validate(p, md, profile, f"{tag}:{p}")) for p, md in jobs]
            )
        return run

    async def run_lanes(groups, tag):
        # groups: {profile: [(path, mode)]}. Returns (results, blocked_profiles).
        profiles = list(groups.keys())
        outs = await ctx.parallel(
            [lane_thunk(p, exclusive_of.get(p, False), groups[p], tag) for p in profiles]
        )
        results, dead = [], []
        for p, out in zip(profiles, outs):
            rows = [r for r in (out or []) if r]
            if not rows or _all_blocked(rows):
                dead.append(p)
            results.extend(rows)
        return results, dead

    per_journey = {}

    def note(results):
        for r in results:
            per_journey[str(r.get("journey"))] = r.get("state")

    ctx.phase("Validate")
    first = {}
    for lane in lanes:
        first[str(lane.get("profile"))] = [_journey_entry(e, default_mode) for e in (lane.get("journeys") or [])]
    results, dead = await run_lanes(first, "validate")
    note(results)

    iteration, hard_stop = 0, None
    fixed, parked, product_questions, attempted = [], [], [], []
    if dead:
        hard_stop = f"environment: every journey blocked in lane(s) {dead}"

    while hard_stop is None:
        ctx.phase("Dedupe")
        dd = await ctx.agent(
            f"You are the journey-campaign coordinator. Follow the 'Journey-driven campaign' aggregate step of {skill}. "
            f"Journeys dir {jd}. Dedupe these findings across journeys: one product defect in several journeys is "
            "one finding. Append them to TRACKER.md in one pass, reference each from every affected run file, "
            f"reindex once with journeys_index, commit the journeys dir once per {convention}. Return every unique "
            "suspected-regression as {id, journey, steps, expected, observed, evidence, repro}, the ids of "
            "product-question findings, and environment_spike true when environment findings dominate. "
            f"Validator results: {results}",
            label=f"dedupe:{iteration}", model=m.get("strong"), cwd=repo, schema=DEDUPE,
        )
        if not dd:
            hard_stop = "dedupe failed"
            break
        for q in dd.get("product_questions") or []:
            if q not in product_questions:
                product_questions.append(q)
        if dd.get("environment_spike"):
            hard_stop = "environment: environment findings spiked"
            break
        todo = [f for f in (dd.get("regressions") or []) if f.get("id") and f.get("id") not in attempted]
        if fix_loop == "report-only" or not todo:
            break
        if iteration >= max_iter:
            hard_stop = f"iteration budget {max_iter} reached"
            break
        iteration += 1
        for f in todo:
            attempted.append(f.get("id"))

        ctx.phase("Fix")

        def fix_thunk(f):
            async def run():
                r = await ctx.agent(
                    f"Act as the agent defined in {coder_md}. Read it first and follow it. Fix this product defect "
                    f"in an isolated git worktree of {repo} on a new branch journey-fix/{f.get('id')}. Never edit "
                    "journeys or the journeys dir. The acceptance bar is the repo's own gates (tests, lint). "
                    f"Commit on that branch citing finding {f.get('id')}; do not merge it. Defect: {f}",
                    label=f"fix:{f.get('id')}", model=m.get("strong"), cwd=repo, schema=FIX,
                )
                if not r or r.get("gates") != "pass":
                    raise ValueError(f"fix {f.get('id')} did not pass the repo's gates")
                return {**f, "fix": r}
            return run

        fixes = await ctx.parallel([fix_thunk(f) for f in todo])
        ready = [r for r in fixes if r]
        for f, r in zip(todo, fixes):
            if not r:
                parked.append({"id": f.get("id"), "why": "fix attempt failed"})
        if not ready:
            hard_stop = "every fix attempt failed"
            break

        ctx.phase("Land")
        land = await ctx.agent(
            f"Coordinator for {repo}: merge these fix branches one at a time into the branch checked out in "
            "the repo, in the order given; skip a branch that conflicts. Run the repo's gates once after the "
            "last merge and revert any merge that broke them. Return the landed and not-landed finding ids. "
            f"Fixes: {[{'id': r.get('id'), 'fix': r.get('fix')} for r in ready]}",
            label=f"land:{iteration}", model=m.get("strong"), cwd=repo, schema=LAND,
        )
        landed_ids = (land or {}).get("landed") or []
        landed = [r for r in ready if r.get("id") in landed_ids]
        for r in ready:
            if r.get("id") not in landed_ids:
                parked.append({"id": r.get("id"), "why": "fix did not land"})
        if not landed:
            hard_stop = "no fix landed"
            break

        ctx.phase("Revalidate")
        # One validator per journey, scoped to the union of the failed steps of its landed fixes.
        steps_of = {}
        for r in landed:
            j = str(r.get("journey"))
            steps_of.setdefault(j, [])
            for s in r.get("steps") or []:
                if s not in steps_of[j]:
                    steps_of[j].append(s)
        groups = {}
        for j, steps in steps_of.items():
            groups.setdefault(profile_of.get(j, "default"), []).append((j, f"changed-only({steps})"))
        again, dead = await run_lanes(groups, f"revalidate:{iteration}")
        note(again)
        state_of = {}
        for r in again:
            for s in r.get("steps") or []:
                state_of[(str(r.get("journey")), str(s.get("id")))] = s.get("state")
        for r in landed:
            j = str(r.get("journey"))
            if all(state_of.get((j, str(s))) == "pass" for s in (r.get("steps") or [])):
                fixed.append({"id": r.get("id"), "fix": r.get("fix")})
            else:
                parked.append({"id": r.get("id"), "why": "failed again after a fix"})
        if dead:
            hard_stop = f"environment: every journey blocked in lane(s) {dead}"
            break
        # Re-triage: new findings from the revalidation feed the next dedupe.
        results = again

    ctx.phase("Report")
    open_ids = [i for i in attempted if i not in [f.get("id") for f in fixed] and i not in [p.get("id") for p in parked]]
    rep = await ctx.agent(
        f"Write the single campaign report per the 'Report' section of {skill} to {report_path}. "
        f"Per-journey final state {per_journey}; fixed {fixed}; parked {parked}; still open {open_ids}; "
        f"product questions needing a decision {product_questions}; iterations used {iteration}; hard stop "
        f"{hard_stop}. Say what was not covered and why. Commit the journeys dir per {convention}. "
        "Return the report path and the commit.",
        label="report", model=m.get("cheap"), cwd=repo, schema={"type": "object"},
    )
    return {
        "per_journey": per_journey,
        "findings": {"fixed": fixed, "open": open_ids, "parked": parked, "product_questions": product_questions},
        "iterations": iteration,
        "hard_stop": hard_stop,
        "report": rep,
    }
