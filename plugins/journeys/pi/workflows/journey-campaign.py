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
        "commit": {"type": "string"},
    },
    "required": ["landed", "not_landed", "gates"],
}


def _affected(f):
    # The journeys and steps a deduped regression broke: [(journey, [step ids])].
    # A regression with no journey or no step ids cannot be re-verified, so it yields [].
    rows = f.get("affected")
    if not isinstance(rows, list):
        rows = [{"journey": f.get("journey"), "steps": f.get("steps")}]
    out = []
    for row in rows:
        if not isinstance(row, dict):
            return []
        j, steps = row.get("journey"), row.get("steps")
        if not j or not isinstance(steps, list) or not steps:
            return []
        out.append((str(j), [str(s) for s in steps]))
    return out


def _sha(value):
    # An immutable commit id: a full SHA-1 or SHA-256 hex digest. A branch, a tag or a short id is not.
    s = value if isinstance(value, str) else ""
    return len(s) in (40, 64) and all(c in "0123456789abcdef" for c in s)


def _journey_entry(entry, default_mode):
    if isinstance(entry, dict):
        return str(entry.get("path") or ""), str(entry.get("mode") or default_mode)
    return str(entry), default_mode


def _absent_on(fid, check, build):
    # The one gate to "fixed": the latest dedupe succeeded, ran on `build`, `build` was observed, and the
    # dedupe did not return fid. A failed or skipped dedupe, one on an older build, or one on a build a
    # validator never reported on (crash, timeout, no rows) confirms nothing.
    return (isinstance(check, dict) and check.get("ok") is True and check.get("observed") is True
            and bool(build) and check.get("build") == build and fid not in (check.get("ids") or []))


def _observed(results, paths, build):
    # A build is observed only when every journey dispatched on it came back from a validator that
    # finished on that build with a findings list (empty counts) and step results. A crash, a timeout,
    # a missing reply, a blocked lane or a run on another build leaves the whole build unobserved.
    if not build or not paths:
        return False
    for path in paths:
        if not any(
            isinstance(r, dict) and str(r.get("journey")) == path and r.get("state") != "blocked"
            and r.get("commit") == build and isinstance(r.get("findings"), list)
            and isinstance(r.get("steps"), list)
            for r in results
        ):
            return False
    return True


def _report_written(rep):
    # The report counts as written only when its agent named the report path and the commit it landed in.
    return isinstance(rep, dict) and bool(rep.get("path")) and _sha(rep.get("commit"))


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
    max_iter = a.get("max_iter", 3)
    if isinstance(max_iter, str) and max_iter.strip().lstrip("-").isdigit():
        max_iter = int(max_iter)
    if isinstance(max_iter, bool) or not isinstance(max_iter, int):
        return {"error": f"max_iter must be an integer, got {max_iter!r}"}
    build_sha = a.get("build_sha")
    if build_sha is not None and not _sha(build_sha):
        return {"error": f"build_sha must be a full commit SHA, got {build_sha!r}"}
    default_mode = str(a.get("mode") or "full")
    coder_md = str(a.get("coder_md") or "")
    report_path = str(a.get("report_path") or "")
    land_branch = str(a.get("land_branch") or "")

    missing = [k for k in ("pkg_root", "journeys_dir", "repo_dir", "lanes", "report_path") if not a.get(k)]
    if missing:
        return {"error": f"missing args: {missing}"}
    if fix_loop == "fix-direct":
        return {"error": "fix-direct needs the lead's own context; run it from the skill, not this workflow"}
    if fix_loop not in ("report-only", "dispatch-coder"):
        return {"error": f"unknown fix_loop {fix_loop}"}
    if fix_loop == "dispatch-coder" and not coder_md:
        return {"error": "dispatch-coder needs args.coder_md, the coder agent's .md path"}
    if fix_loop == "dispatch-coder" and not land_branch:
        return {"error": "dispatch-coder needs args.land_branch, the branch fixes land on"}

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

    async def validate(path, mode, profile, label, pin=""):
        build = (
            f"Run against exactly commit {pin}: check it out detached in an isolated git worktree of {repo} "
            "and build from there. " if pin else ""
        )
        r = await ctx.agent(
            validator + f"Journey {path}; journeys dir {jd}; mode {mode}; interface profile {profile}. " + build
            + "Return per-step results (id, state), amendments, findings (with journey, step, expected, observed, "
            "evidence, triage, severity), the run file path, and commit: the full SHA of the build you ran.",
            label=label, model=m.get("strong"), cwd=repo, schema=RESULT,
        )
        if not r:
            return {"journey": path, "state": "blocked", "steps": [], "findings": [], "error": "validator failed"}
        return {**r, "journey": path, "profile": profile}

    def lane_thunk(profile, exclusive, jobs, tag, pin):
        # jobs: [(path, mode)]. An exclusive profile is one serial lane (one app instance).
        async def run():
            if exclusive:
                out = []
                for path, mode in jobs:
                    out.append(await validate(path, mode, profile, f"{tag}:{path}", pin))
                return out
            return await ctx.parallel(
                [(lambda p=p, md=md: validate(p, md, profile, f"{tag}:{p}", pin)) for p, md in jobs]
            )
        return run

    async def run_lanes(groups, tag, pin=""):
        # groups: {profile: [(path, mode)]}. Returns (results, blocked_profiles).
        profiles = list(groups.keys())
        outs = await ctx.parallel(
            [lane_thunk(p, exclusive_of.get(p, False), groups[p], tag, pin) for p in profiles]
        )
        results, dead = [], []
        for p, out in zip(profiles, outs):
            rows = [r for r in (out or []) if r]
            if not rows or _all_blocked(rows):
                dead.append(p)
            results.extend(rows)
        return results, dead

    per_journey = {}
    # Every finding any validator returned, from every lane and round, tagged with its journey and build.
    # It reaches the report whatever stops the run, so a failed or skipped dedupe cannot lose one.
    raw = []
    # Findings from a run on any build but the current one: recorded, never acted on.
    stale = []

    def note(results):
        for r in results:
            per_journey[str(r.get("journey"))] = r.get("state")

    def bind(results, build):
        # Splits results into those run on the current build and the rest. Only the first may drive
        # any action (dedupe, fix, land); the rest are recorded as stale and noted as unverified.
        current, noted = [], []
        for r in results:
            on = bool(build) and r.get("commit") == build
            for f in r.get("findings") or []:
                tag = {"journey": r.get("journey"), "commit": r.get("commit")}
                row = {**tag, **f} if isinstance(f, dict) else {**tag, "finding": f}
                raw.append(row if on else {**row, "stale": True})
                if not on:
                    stale.append(row)
            if on:
                current.append(r)
                noted.append(r)
            else:
                noted.append(r if r.get("state") == "blocked" else {
                    **r, "state": "unverified", "steps": [],
                    "error": f"ran against {r.get('commit')!r}, not the current build {build!r}"})
        note(noted)
        return current

    ctx.phase("Validate")
    first = {}
    for lane in lanes:
        first[str(lane.get("profile"))] = [_journey_entry(e, default_mode) for e in (lane.get("journeys") or [])]
    results, dead = await run_lanes(first, "validate", build_sha or "")
    seen = {r.get("commit") for r in results if (r or {}).get("state") != "blocked"}
    build = build_sha
    if not build:
        # Without a pinned build, the current build is the one every validator reports.
        # Sandbox builtins only: Crew's workflow sandbox has no next() or iter().
        only = list(seen)
        build = only[0] if len(only) == 1 and _sha(only[0]) else None
    observed = _observed(results, [p for jobs in first.values() for p, _ in jobs], build)
    results = bind(results, build)

    iteration, hard_stop = 0, None
    if not build and seen:
        hard_stop = "no single build: validators ran different or unnamed builds; nothing acted on"
    fixed, parked, product_questions, attempted = [], [], [], []
    # Defects whose recheck passed, waiting for a successful dedupe on that build to confirm them.
    pending = []
    # The latest dedupe: {ok, build, ids}. Every move to fixed goes through _absent_on(id, check, build).
    check = None
    # Findings a failed or errored step left unconfirmed: {id, step, build, why}. Each stays open.
    gaps = []

    def gap(fid, step, why):
        if fid and not any(g.get("id") == fid and g.get("step") == step for g in gaps):
            gaps.append({"id": fid, "step": step, "build": build, "why": why})
    # Fixed defects a later build showed again: {id, fixed_on, seen_on}. They count as open.
    reopened = []
    # Every deduped regression, recorded before any exit, so an early stop cannot drop one.
    known = []
    land_commit = ""
    # A blocked lane stops fixing, but only after the working lanes' findings are deduped and recorded.
    stop_after_dedupe = f"environment: every journey blocked in lane(s) {dead}" if dead else None

    while hard_stop is None:
        if not results and not dead:
            # Nothing ran on the current build, so there is nothing to dedupe or act on.
            break
        ctx.phase("Dedupe")
        dd = await ctx.agent(
            f"You are the journey-campaign coordinator. Follow the 'Journey-driven campaign' aggregate step of {skill}. "
            f"Journeys dir {jd}. Dedupe these findings across journeys: one product defect in several journeys is "
            "one finding. Append them to TRACKER.md in one pass, reference each from every affected run file, "
            f"reindex once with journeys_index, commit the journeys dir once per {convention}. Return every unique "
            "suspected-regression as {id, affected: [{journey, steps}], expected, observed, evidence, repro}, "
            "where affected lists every journey the defect broke with the ids of its failed steps; the ids of "
            "product-question findings; and environment_spike true when environment findings dominate. "
            f"Validator results: {results}",
            label=f"dedupe:{iteration}", model=m.get("strong"), cwd=repo, schema=DEDUPE,
        )
        if not isinstance(dd, dict):
            check = {"ok": False, "build": build, "ids": [], "observed": observed}
            for i in known + [p.get("id") for p in pending] + [f.get("id") for f in fixed]:
                gap(i, f"dedupe:{iteration}", f"dedupe failed on build {build}; state unconfirmed")
            hard_stop = "dedupe failed"
            break
        for q in dd.get("product_questions") or []:
            if q not in product_questions:
                product_questions.append(q)
        for f in dd.get("regressions") or []:
            if f.get("id") and f.get("id") not in known:
                known.append(f.get("id"))
        # A defect's state follows the latest build that observed it. dd deduped runs on the current
        # build only, so a fixed id it returns was seen again after its fix: withdraw the credit. The
        # no-retry rule (attempted) still holds, so it ends the run open.
        again_ids = [f.get("id") for f in dd.get("regressions") or [] if f.get("id")]
        check = {"ok": True, "build": build, "ids": again_ids, "observed": observed}
        blind = f"build {build} unobserved: a validator crashed, timed out or returned no rows; state unconfirmed"
        for f in [f for f in fixed if not _absent_on(f.get("id"), check, build)]:
            fixed.remove(f)
            if f.get("id") in again_ids:
                reopened.append({"id": f.get("id"), "fixed_on": f.get("commit"), "seen_on": build})
            else:
                gap(f.get("id"), f"dedupe:{iteration}", blind)
        for p in pending:
            if _absent_on(p.get("id"), check, build):
                fixed.append({**p, "confirmed_on": build})
            elif p.get("id") in again_ids:
                reopened.append({"id": p.get("id"), "fixed_on": p.get("commit"), "seen_on": build})
            else:
                gap(p.get("id"), f"dedupe:{iteration}", blind)
        pending = []
        if stop_after_dedupe:
            hard_stop = stop_after_dedupe
            break
        if dd.get("environment_spike"):
            hard_stop = "environment: environment findings spiked"
            break
        todo = []
        for f in dd.get("regressions") or []:
            if not f.get("id") or f.get("id") in attempted:
                continue
            if fix_loop != "report-only" and not _affected(f):
                attempted.append(f.get("id"))
                parked.append({"id": f.get("id"), "why": "no affected journey steps recorded; cannot re-verify"})
                continue
            todo.append(f)
        if fix_loop == "report-only" or not todo:
            break
        if max_iter <= 0 or iteration >= max_iter:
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
                    f"Commit on that branch citing finding {f.get('id')}; do not merge it. Return commit: the "
                    f"full SHA your gates passed on. Defect: {f}",
                    label=f"fix:{f.get('id')}", model=m.get("strong"), cwd=repo, schema=FIX,
                )
                if not r or r.get("gates") != "pass":
                    raise ValueError(f"fix {f.get('id')} did not pass the repo's gates")
                if not _sha(r.get("commit")):
                    raise ValueError(f"fix {f.get('id')} named no full commit SHA for the build its gates passed on")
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
        if max_iter <= 0 or iteration > max_iter:
            for r in ready:
                parked.append({"id": r.get("id"), "why": "iteration budget left no landing"})
            hard_stop = f"iteration budget {max_iter} reached"
            break
        land = await ctx.agent(
            f"Coordinator for {repo}: land these fix branches on {land_branch} through the repo's own reviewed "
            "landing path (its AGENTS.md, CONTRIBUTING and branch protection). Work in an isolated git worktree "
            f"of {land_branch}, never the canonical checkout or whatever branch it has checked out. Integrate the "
            "branches one at a time in the order given and skip a branch that conflicts. Where the repo requires "
            "a review before a change reaches that branch, open the review and report the fix not landed; never "
            "bypass a review or branch protection. Run the repo's gates once on the combined result and revert "
            "any branch that broke them; return gates 'pass' only when they pass on the final commit, and that "
            "commit as its full SHA (never a branch name). Return the landed and not-landed finding ids. "
            f"Fixes: {[{'id': r.get('id'), 'fix': r.get('fix')} for r in ready]}",
            label=f"land:{iteration}", model=m.get("strong"), cwd=repo, schema=LAND,
        )
        landed_ids = (land or {}).get("landed") or []
        if (land or {}).get("gates") != "pass":
            for r in ready:
                parked.append({"id": r.get("id"), "why": "post-land gates did not pass"})
            hard_stop = f"post-land gates did not pass on {land_branch}"
            break
        if not _sha(land.get("commit")):
            for r in ready:
                parked.append({"id": r.get("id"), "why": "landing named no full commit SHA to re-verify against"})
            hard_stop = f"landing on {land_branch} named no full commit SHA"
            break
        land_commit = land.get("commit")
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
            for j, steps in _affected(r):
                steps_of.setdefault(j, [])
                for s in steps:
                    if s not in steps_of[j]:
                        steps_of[j].append(s)
        groups = {}
        for j, steps in steps_of.items():
            groups.setdefault(profile_of.get(j, "default"), []).append(
                (j, f"changed-only({steps}) against {land_commit}")
            )
        again, dead = await run_lanes(groups, f"revalidate:{iteration}", land_commit)
        observed = _observed(again, list(steps_of.keys()), land_commit)
        # Only a run on the landed build is evidence about it, or may feed the next round.
        on_build = bind(again, land_commit)
        state_of = {}
        for r in on_build:
            for s in r.get("steps") or []:
                state_of[(str(r.get("journey")), str(s.get("id")))] = s.get("state")
        for r in landed:
            pairs = [(j, s) for j, steps in _affected(r) for s in steps]
            if pairs and all(state_of.get(p) == "pass" for p in pairs):
                # Not fixed yet: only a successful dedupe on this build can confirm it.
                pending.append({"id": r.get("id"), "fix": r.get("fix"), "commit": land_commit})
            else:
                parked.append({"id": r.get("id"), "why": "no passing evidence for every affected step after the fix"})
                gap(r.get("id"), f"revalidate:{iteration}", "recheck failed or gave no passing evidence")
        if dead:
            stop_after_dedupe = f"environment: every journey blocked in lane(s) {dead}"
        # Re-triage: only findings from runs on the landed build feed the next dedupe.
        results = on_build
        build = land_commit

    # Settle: a fix stands only if the latest dedupe, on the latest build, confirmed it.
    for f in [f for f in fixed if not _absent_on(f.get("id"), check, build)]:
        fixed.remove(f)
        gap(f.get("id"), "settle", f"no successful dedupe on the latest build {build} confirmed it")
    for p in pending:
        gap(p.get("id"), "settle", f"recheck passed on {p.get('commit')}, but no successful dedupe confirmed it")
    pending = []

    ctx.phase("Report")
    fixed_ids = [f.get("id") for f in fixed]
    open_ids = [i for i in known if i not in fixed_ids]
    rep = await ctx.agent(
        f"Write the single campaign report per the 'Report' section of {skill} to {report_path}. "
        f"Per-journey final state {per_journey}; fixed {fixed}; parked {parked}; still open {open_ids}; "
        f"reopened after a fix, because a later build showed them again {reopened}; "
        f"product questions needing a decision {product_questions}; iterations used {iteration}; hard stop "
        f"{hard_stop}; gaps, findings a failed or errored step left open and unconfirmed {gaps}; every raw validator finding, with its journey and build {raw}; stale findings from "
        f"runs on another build, not acted on {stale}. Account for each raw "
        "finding that no deduped id covers. Say what was not covered and why. Commit the journeys dir per {convention}. "
        "Return path: the report path, and commit: the full SHA of the commit that holds it.",
        label="report", model=m.get("cheap"), cwd=repo,
        schema={"type": "object", "properties": {"path": {"type": "string"}, "commit": {"type": "string"}},
                "required": ["path", "commit"]},
    )
    result = {
        "per_journey": per_journey,
        "findings": {
            "fixed": fixed, "open": open_ids, "parked": parked, "reopened": reopened,
            "product_questions": product_questions, "raw": raw,
            "stale": stale, "gaps": gaps,
        },
        "iterations": iteration,
        "hard_stop": hard_stop,
        "report": rep,
    }
    if not _report_written(rep):
        # Every mode ends with its report. Without one the run fails; the findings ride in the error.
        raise RuntimeError(f"report not written to {report_path}: report agent returned {rep!r}; "
                           f"run state {result!r}")
    return result
