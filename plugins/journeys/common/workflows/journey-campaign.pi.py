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
        "product_questions": {"type": "array", "items": {"type": ["object", "string"]}},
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


def _report_written(rep):
    # The report counts as written only when its agent named the report path and the commit it landed in.
    return isinstance(rep, dict) and bool(rep.get("path")) and _sha(rep.get("commit"))


# ---------------------------------------------------------------------------------------------------------
# Campaign state: one pure reducer, reduce(state, event) -> state. The workflow below only runs agents,
# turns each reply into an event, and asks schedule() what to run next.
#
# Finding: open -> fixing -> pending -> verified, plus two terminal states: gap and needs-human. Only _verify
# moves a finding to verified: it is pending, and every affected step, including one a later dedupe added, was
# observed passing on the latest build, in an unblocked journey, in results a successful dedupe saw. A landing
# moves every verified finding back to pending on the new build. A product question is needs-human: never
# fixed or landed again, reported, and it keeps its journeys from passing.
# Journey (derived by journey_state): pass only when every known step passed on the latest build, those
# results were deduped, and every finding that affects it is verified.
# Scope: in_scope(s, journey, mode, steps) is the one place that decides which step ids a validated run is judged
# on, for every mode. The reducer records only those ids, as known steps, and the scheduler reruns only known steps
# and the steps open findings name, which in_scope also counts, so no mode can fail or recheck a step outside its
# own scope. A listed step outside the scope, skipped or extra, is ignored. An in-scope step with no result, skipped
# or omitted, is known but unobserved: it keeps any earlier result from the same build and cannot pass a journey
# or verify a finding.
# ---------------------------------------------------------------------------------------------------------

TERMINAL = ("gap", "needs-human")


def _copy(x):
    if isinstance(x, dict):
        return {k: _copy(v) for k, v in x.items()}
    if isinstance(x, list):
        return [_copy(v) for v in x]
    return x


def initial(max_iter, build=None):
    return {
        "build": build if _sha(build) else None, "max_iter": max_iter, "iteration": 0,
        "journeys": {}, "findings": {}, "order": [], "raw": [], "stale": [], "errors": [],
        "reopened": [], "questions": [], "blocked": [], "spike": False,
        "finished": False, "hard_stop": None,
    }


def _jr(s, j):
    if j not in s["journeys"]:
        s["journeys"][j] = {"build": None, "steps": {}, "known": [], "undeduped": [], "blocked": False}
    return s["journeys"][j]


def _error(s, step, why):
    s["errors"].append({"step": step, "build": s["build"], "why": why})


def _step_states(s, f):
    # Each affected step's state on the latest build, or None where it has no result there.
    out = []
    for j, steps in f["affected"]:
        jr = s["journeys"].get(j)
        on = jr is not None and jr["build"] == s["build"]
        for st in steps:
            out.append(jr["steps"].get(st) if on else None)
    return out


def _verify(s):
    # A blocked journey, or one with no results on the latest build, is not passing: its steps were not seen.
    for fid in s["order"]:
        f = s["findings"][fid]
        if f["status"] != "pending":
            continue
        seen = all(
            (s["journeys"].get(j) or {}).get("build") == s["build"] and not s["journeys"][j]["undeduped"]
            and not s["journeys"][j]["blocked"]
            for j, _ in f["affected"]
        )
        if seen and all(x == "pass" for x in _step_states(s, f)):
            f["status"], f["verified_on"], f["why"] = "verified", s["build"], None


def _merge_affected(f, rows):
    # A later sighting can name more journeys or steps; each one must pass before the finding verifies.
    for j, steps in rows:
        hit = [a for a in f["affected"] if a[0] == j]
        if not hit:
            f["affected"].append([j, list(steps)])
            continue
        for st in steps:
            if st not in hit[0][1]:
                hit[0][1].append(st)


def _needs_human(reg):
    # A regression row the validator or dedupe triaged as a product question needs a person's decision.
    return isinstance(reg, dict) and (reg.get("needs_human") is True or reg.get("triage") == "product-question")


def _ask(s, fid, rows, why):
    # needs-human is terminal: no fix, no landing, reported, and its journeys never pass.
    f = s["findings"].get(fid)
    if f is None:
        f = {"id": fid, "status": "needs-human", "affected": [], "fix": None, "landed_on": None,
             "verified_on": None, "why": why}
        s["findings"][fid] = f
        s["order"].append(fid)
    _merge_affected(f, rows)
    if f["status"] != "gap":
        f["status"], f["why"] = "needs-human", why
    if fid not in s["questions"]:
        s["questions"].append(fid)


def _reopen(s, f, why):
    # A finding back to open. One that was verified on some build counts as reopened.
    if f["status"] in ("verified", "pending") and f["verified_on"]:
        s["reopened"].append({"id": f["id"], "fixed_on": f["verified_on"], "seen_on": s["build"]})
        f["verified_on"] = None
    if f["status"] in ("verified", "pending", "fixing", "open"):
        f["status"], f["why"] = "open", why


def _on_build(s, e):
    if s["build"] is None and _sha(e.get("sha")):
        s["build"] = e["sha"]


def _on_validated(s, e):
    b = s["build"]
    j, r = str(e.get("journey")), e.get("result") or {}
    on = bool(b) and r.get("commit") == b
    for f in r.get("findings") or []:
        row = {"journey": j, "commit": r.get("commit"), **(f if isinstance(f, dict) else {"finding": f})}
        s["raw"].append(row if on else {**row, "stale": True})
        if not on:
            s["stale"].append(row)
    if not on:
        _error(s, f"validate:{j}", f"ran against {r.get('commit')!r}, not the current build {b!r}")
        return
    jr = _jr(s, j)
    if jr["build"] != b:
        jr["build"], jr["steps"], jr["undeduped"] = b, {}, []
    jr["blocked"] = False
    rows = [st for st in r.get("steps") or [] if isinstance(st, dict) and st.get("id") is not None]
    scope = in_scope(s, j, e.get("mode"), rows)
    for sid in scope:
        if sid not in jr["known"]:
            jr["known"].append(sid)
    for st in rows:
        sid = str(st.get("id"))
        if sid in scope and st.get("state") != "skipped":
            jr["steps"][sid] = "pass" if st.get("state") == "pass" else "fail"
    jr["undeduped"].append(r)
    for fid in s["order"]:
        f = s["findings"][fid]
        if f["status"] in ("pending", "verified") and "fail" in _step_states(s, f):
            _reopen(s, f, f"an affected step failed on {b}")


def _on_validator_failed(s, e):
    j, kind = str(e.get("journey")), str(e.get("kind") or "crash")
    if kind == "blocked":
        _jr(s, j)["blocked"] = True
        if j not in s["blocked"]:
            s["blocked"].append(j)
    _error(s, f"validate:{j}", f"validator {kind} on {s['build']}; its steps stay unverified")


def _on_dedupe_ok(s, e):
    covered, raised = [], {}
    for j in e.get("journeys") or []:
        jr = s["journeys"].get(str(j))
        if jr is not None and jr["build"] == s["build"]:
            # The finding ids each covered journey's validators raised on this build: what links a bare question.
            for r in jr["undeduped"]:
                for f in r.get("findings") or []:
                    fid = f.get("id") if isinstance(f, dict) else f
                    if isinstance(fid, str) and fid and str(j) not in raised.setdefault(fid, []):
                        raised[fid].append(str(j))
            jr["undeduped"] = []
            covered.append(str(j))
    for reg in e.get("regressions") or []:
        fid = reg.get("id") if isinstance(reg, dict) else None
        if not fid:
            continue
        if _needs_human(reg):
            _ask(s, fid, _affected(reg), f"needs a person's decision (seen on {s['build']})")
            continue
        f = s["findings"].get(fid)
        if f is not None:
            _merge_affected(f, _affected(reg))
            _reopen(s, f, f"dedupe returned it on {s['build']}")
            continue
        aff = [[j, steps] for j, steps in _affected(reg)]
        s["findings"][fid] = {
            "id": fid, "status": "open" if aff else "gap", "affected": aff, "fix": None,
            "landed_on": None, "verified_on": None,
            "why": None if aff else "no affected journey steps recorded; cannot re-verify",
        }
        s["order"].append(fid)
    for q in e.get("questions") or []:
        # A question fails only the journeys it is linked to: those the dedupe names for it, else those whose
        # validators raised it, else the one journey this dedupe covered. Unlinked, it is reported and fails none.
        qid = q.get("id") if isinstance(q, dict) else q
        if not qid:
            continue
        rows = (_affected(q) if isinstance(q, dict) else []) or [(j, []) for j in raised.get(qid, [])]
        if not rows and qid not in s["findings"] and len(covered) == 1:
            rows = [(covered[0], [])]
        _ask(s, qid, rows, f"product question on {s['build']}; needs a person's decision")
    if e.get("spike"):
        s["spike"] = True
    _verify(s)


def _on_dedupe_failed(s, e):
    _error(s, "dedupe", f"dedupe failed on {s['build']}: {e.get('why') or 'no reply'}; nothing confirmed")


def _on_iterate(s, _e):
    s["iteration"] += 1


def _on_fix_ok(s, e):
    f = s["findings"].get(e.get("id"))
    if f and f["status"] == "open" and _sha((e.get("fix") or {}).get("commit")):
        f["status"], f["fix"], f["why"] = "fixing", e.get("fix"), None


def _on_fix_failed(s, e):
    f = s["findings"].get(e.get("id"))
    if f and f["status"] == "open":
        f["why"] = e.get("why") or "fix attempt failed"
        _error(s, f"fix:{f['id']}", f["why"])


def _on_land(s, e):
    rows = [s["findings"][i] for i in s["order"]]
    commit = e.get("commit")
    if not e.get("ok") or not _sha(commit):
        why = e.get("why") or "landing failed"
        for f in rows:
            if f["status"] == "fixing":
                f["status"], f["why"] = "open", why
        _error(s, "land", why)
        return
    s["build"] = commit
    for jr in s["journeys"].values():
        # Results from before a landing say nothing about the landed build, even at the same SHA.
        jr["build"], jr["steps"], jr["undeduped"] = None, {}, []
    landed = e.get("landed") or []
    for f in rows:
        if f["status"] == "fixing" and f["id"] in landed:
            f["status"], f["landed_on"], f["why"] = "pending", commit, None
        elif f["status"] == "fixing":
            f["status"], f["why"] = "open", f"fix did not land on {commit}"
        elif f["status"] == "verified":
            f["status"], f["why"] = "pending", f"verified on {f['verified_on']}; re-verify on {commit}"


def _on_finish(s, e):
    why = e.get("why")
    s["finished"], s["hard_stop"] = True, why
    if not why:
        return
    for f in s["findings"].values():
        if f["status"] not in ("verified",) + TERMINAL:
            f["status"], f["why"] = "gap", why + (f"; {f['why']}" if f["why"] else "")


HANDLERS = {
    "build": _on_build, "validated": _on_validated, "validator_failed": _on_validator_failed,
    "dedupe_ok": _on_dedupe_ok, "dedupe_failed": _on_dedupe_failed, "iterate": _on_iterate,
    "fix_ok": _on_fix_ok, "fix_failed": _on_fix_failed, "land": _on_land, "finish": _on_finish,
}


def reduce(state, event):
    """The next campaign state: a new value, never a change to state. A finished state takes no events."""
    s = _copy(state)
    handler = HANDLERS.get(event.get("type"))
    if handler is None:
        raise ValueError(f"unknown campaign event {event.get('type')!r}")
    if not s["finished"]:
        handler(s, event)
    return s


def scope_of(mode):
    # The step ids a changed-only(S1,S2) mode names, or None for any other mode.
    m = str(mode or "").strip()
    if not m.startswith("changed-only(") or ")" not in m:
        return None
    ids = [x.strip(" []'\"") for x in m[len("changed-only("):m.index(")")].split(",")]
    return [x for x in ids if x] or None


def in_scope(s, j, mode, steps):
    # The step ids a run of journey j in this mode is judged on; the reducer records only these.
    # changed-only(ids): those ids, listed by the validator or not. smoke: the steps the validator ran, plus every
    # step a finding that is not terminal requires of j. full, or any other mode: every listed step, since nothing
    # is out of a full run's scope.
    named = scope_of(mode)
    if named is not None:
        return named
    listed = [str(st.get("id")) for st in steps]
    if str(mode or "").strip() != "smoke":
        return listed
    out = [str(st.get("id")) for st in steps if st.get("state") != "skipped"]
    for fid in s["order"]:
        f = s["findings"][fid]
        if f["status"] in TERMINAL:
            continue
        for jj, sts in f["affected"]:
            out += [st for st in sts if jj == j and st not in out]
    return out


def event_for(journey, build, reply, mode=None):
    # The event a validator reply makes. Crew's ctx.agent returns nothing for a crash and a timeout alike.
    # mode: the mode string the run was sent, which in_scope reads.
    if not isinstance(reply, dict):
        return {"type": "validator_failed", "journey": journey, "kind": "crash or timeout"}
    if reply.get("state") == "blocked":
        return {"type": "validator_failed", "journey": journey, "kind": "blocked"}
    if reply.get("commit") != build:
        # A run on another build is recorded as stale by the reducer, whatever else it carries.
        return {"type": "validated", "journey": journey, "result": reply, "mode": mode}
    if not isinstance(reply.get("steps"), list) or not isinstance(reply.get("findings"), list):
        return {"type": "validator_failed", "journey": journey, "kind": "malformed reply"}
    return {"type": "validated", "journey": journey, "result": reply, "mode": mode}


def single_build(replies):
    # Without a pinned build, the current build is the one build every replying validator names.
    seen = []
    for r in replies:
        if isinstance(r, dict) and r.get("state") != "blocked" and r.get("commit") not in seen:
            seen.append(r.get("commit"))
    return seen[0] if len(seen) == 1 and _sha(seen[0]) else None


def schedule(s, fix_loop, paths):
    # What the next pass must run: {stop, done, dedupe, fix, recheck}. recheck maps journey -> None (full run)
    # or the steps to rerun. Every open finding and every step not passed on the latest build is scheduled
    # again on each pass until the budget ends.
    plan = {"stop": None, "done": False, "dedupe": False, "fix": [], "recheck": {}}
    b = s["build"]
    if b is None:
        plan["stop"] = "no single build: validators ran different or unnamed builds; nothing acted on"
    if plan["stop"] is None and s["blocked"]:
        plan["stop"] = f"environment: blocked validator for {s['blocked']}"
    if plan["stop"] is None and s["spike"]:
        plan["stop"] = "environment: environment findings spiked"
    plan["dedupe"] = any(jr["build"] == b and jr["undeduped"] for jr in s["journeys"].values())
    if plan["stop"]:
        return plan
    if fix_loop == "report-only":
        if plan["dedupe"]:
            plan["stop"] = "dedupe failed; report-only allows no retry"
        else:
            plan["done"] = True
        return plan
    plan["fix"] = [i for i in s["order"] if s["findings"][i]["status"] == "open"]
    wanted, parked = {}, {}
    for j in paths:
        wanted.setdefault(j, [])
    for i in s["order"]:
        f = s["findings"][i]
        if f["status"] == "needs-human":
            # Its steps wait on a person; rerunning them cannot change the answer.
            for j, steps in f["affected"]:
                parked.setdefault(j, []).extend(steps)
        elif f["status"] != "gap":
            for j, steps in f["affected"]:
                wanted.setdefault(j, [])
                for st in steps:
                    if st not in wanted[j]:
                        wanted[j].append(st)
    for j, extra in wanted.items():
        jr = s["journeys"].get(j)
        if jr is None or jr["build"] != b or not jr["steps"]:
            plan["recheck"][j] = None
            continue
        steps = [st for st in jr["known"] + [x for x in extra if x not in jr["known"]]
                 if jr["steps"].get(st) != "pass" and st not in parked.get(j, [])]
        if steps:
            plan["recheck"][j] = steps
    plan["done"] = not plan["fix"] and not plan["recheck"] and not plan["dedupe"]
    return plan


def journey_state(s, j):
    jr = s["journeys"].get(j)
    if jr is None:
        return "unverified"
    if jr["blocked"]:
        return "blocked"
    mine = [s["findings"][i] for i in s["order"] if any(a[0] == j for a in s["findings"][i]["affected"])]
    on = jr["build"] == s["build"] and bool(s["build"])
    if (on and "fail" in [jr["steps"].get(st) for st in jr["known"]]) or any(
            f["status"] in ("open",) + TERMINAL for f in mine):
        return "fail"
    if (on and jr["known"] and all(jr["steps"].get(st) == "pass" for st in jr["known"])
            and not jr["undeduped"] and all(f["status"] == "verified" for f in mine)):
        return "pass"
    return "unverified"


def summarize(s, paths):
    names = list(paths) + [j for j in s["journeys"] if j not in paths]
    rows = [s["findings"][i] for i in s["order"]]
    return {
        "per_journey": {j: journey_state(s, j) for j in names},
        "findings": {
            "fixed": [{"id": f["id"], "fix": f["fix"], "commit": f["landed_on"], "verified_on": f["verified_on"]}
                      for f in rows if f["status"] == "verified"],
            "open": [f["id"] for f in rows if f["status"] != "verified"],
            "gaps": [{"id": f["id"], "why": f["why"]} for f in rows if f["status"] == "gap"],
            "needs_human": [{"id": f["id"], "why": f["why"]} for f in rows if f["status"] == "needs-human"],
            "reopened": s["reopened"], "product_questions": s["questions"], "raw": s["raw"],
            "stale": s["stale"], "errors": s["errors"],
        },
        "iterations": s["iteration"],
        "build": s["build"],
        "hard_stop": s["hard_stop"],
    }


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
    exclusive_of, profile_of, mode_of, paths = {}, {}, {}, []
    for lane in lanes:
        exclusive_of[str(lane.get("profile"))] = bool(lane.get("exclusive"))
        for entry in lane.get("journeys") or []:
            path, mode = _journey_entry(entry, default_mode)
            profile_of[path], mode_of[path] = str(lane.get("profile")), mode
            if path not in paths:
                paths.append(path)

    async def validate(path, mode, profile, label, pin):
        build = (
            f"Run against exactly commit {pin}: check it out detached in an isolated git worktree of {repo} "
            "and build from there. " if pin else ""
        )
        return await ctx.agent(
            validator + f"Journey {path}; journeys dir {jd}; mode {mode}; interface profile {profile}. " + build
            + "Return per-step results (id, state), amendments, findings (with journey, step, expected, observed, "
            "evidence, triage, severity), the run file path, and commit: the full SHA of the build you ran.",
            label=label, model=m.get("strong"), cwd=repo, schema=RESULT,
        )

    def lane_thunk(profile, jobs, tag, pin):
        # jobs: [(path, mode)]. An exclusive profile is one serial lane (one app instance).
        async def run():
            if exclusive_of.get(profile, False):
                out = []
                for path, mode in jobs:
                    out.append(await validate(path, mode, profile, f"{tag}:{path}", pin))
                return out
            return await ctx.parallel(
                [(lambda p=p, md=md: validate(p, md, profile, f"{tag}:{p}", pin)) for p, md in jobs]
            )
        return run

    async def run_lanes(jobs, tag, pin):
        # jobs: [(path, mode)]. Returns [(path, reply or None)] in the order given.
        groups = {}
        for path, mode in jobs:
            groups.setdefault(profile_of.get(path, "default"), []).append((path, mode))
        profiles = list(groups.keys())
        outs = await ctx.parallel([lane_thunk(p, groups[p], tag, pin) for p in profiles])
        got = {}
        for p, out in zip(profiles, outs):
            rows = out if isinstance(out, list) else []
            for (path, _), reply in zip(groups[p], rows + [None] * (len(groups[p]) - len(rows))):
                got[path] = reply
        return [(path, got.get(path)) for path, _ in jobs]

    state = initial(max_iter, build_sha)

    ctx.phase("Validate")
    first = await run_lanes([(p, mode_of[p]) for p in paths], "validate", build_sha or "")
    if not build_sha:
        state = reduce(state, {"type": "build", "sha": single_build([r for _, r in first])})
    for path, reply in first:
        state = reduce(state, event_for(path, state["build"], reply, mode_of[path]))

    while True:
        if schedule(state, fix_loop, paths)["dedupe"]:
            ctx.phase("Dedupe")
            sent = [j for j, jr in state["journeys"].items() if jr["build"] == state["build"] and jr["undeduped"]]
            results = [r for j in sent for r in state["journeys"][j]["undeduped"]]
            dd = await ctx.agent(
                f"You are the journey-campaign coordinator. Follow the 'Journey-driven campaign' aggregate step of "
                f"{skill}. Journeys dir {jd}. Dedupe these findings across journeys: one product defect in several "
                "journeys is one finding. Append them to TRACKER.md in one pass, reference each from every affected "
                f"run file, reindex once with journeys_index, commit the journeys dir once per {convention}. Return "
                "every unique suspected-regression as {id, affected: [{journey, steps}], expected, observed, "
                "evidence, repro}, where affected lists every journey the defect broke with the ids of its failed "
                "steps; every product question as {id, affected: [{journey, steps}]}, listing only the journeys "
                "that raised it; and environment_spike true when environment findings "
                f"dominate. Build {state['build']}. Validator results: {results}",
                label=f"dedupe:{state['iteration']}", model=m.get("strong"), cwd=repo, schema=DEDUPE,
            )
            if isinstance(dd, dict) and isinstance(dd.get("regressions"), list):
                state = reduce(state, {
                    "type": "dedupe_ok", "journeys": sent, "regressions": dd.get("regressions"),
                    "questions": dd.get("product_questions") or [], "spike": bool(dd.get("environment_spike")),
                })
            else:
                state = reduce(state, {"type": "dedupe_failed", "why": "no reply" if dd is None else "malformed"})
        plan = schedule(state, fix_loop, paths)
        if plan["stop"]:
            state = reduce(state, {"type": "finish", "why": plan["stop"]})
            break
        if plan["done"]:
            state = reduce(state, {"type": "finish", "why": None})
            break
        if state["iteration"] >= max_iter:
            state = reduce(state, {"type": "finish", "why": f"iteration budget {max_iter} reached"})
            break
        state = reduce(state, {"type": "iterate"})
        k = state["iteration"]

        if plan["fix"]:
            ctx.phase("Fix")
            todo = [state["findings"][i] for i in plan["fix"]]

            def fix_thunk(f):
                async def run():
                    return await ctx.agent(
                        f"Act as the agent defined in {coder_md}. Read it first and follow it. Fix this product "
                        f"defect in an isolated git worktree of {repo} on the branch journey-fix/{f['id']} (reuse it "
                        "if it exists). Never edit journeys or the journeys dir. The acceptance bar is the repo's own "
                        f"gates (tests, lint). Commit on that branch citing finding {f['id']}; do not merge it. "
                        f"Return commit: the full SHA your gates passed on. Defect: {f['id']}, affected "
                        f"{f['affected']}; last attempt: {f['why']}",
                        label=f"fix:{f['id']}:{k}", model=m.get("strong"), cwd=repo, schema=FIX,
                    )
                return run

            fixes = await ctx.parallel([fix_thunk(f) for f in todo])
            for f, r in zip(todo, fixes):
                if isinstance(r, dict) and r.get("gates") == "pass" and _sha(r.get("commit")):
                    state = reduce(state, {"type": "fix_ok", "id": f["id"], "fix": r})
                else:
                    why = "fix named no full commit SHA" if isinstance(r, dict) and r.get("gates") == "pass" else (
                        "fix did not pass the repo's gates")
                    state = reduce(state, {"type": "fix_failed", "id": f["id"], "why": why})

            ready = [state["findings"][i] for i in state["order"] if state["findings"][i]["status"] == "fixing"]
            if ready:
                ctx.phase("Land")
                land = await ctx.agent(
                    f"Coordinator for {repo}: land these fix branches on {land_branch} through the repo's own "
                    "reviewed landing path (its AGENTS.md, CONTRIBUTING and branch protection). Work in an isolated "
                    f"git worktree of {land_branch}, never the canonical checkout or whatever branch it has checked "
                    "out. Integrate the branches one at a time in the order given and skip a branch that conflicts. "
                    "Where the repo requires a review before a change reaches that branch, open the review and report "
                    "the fix not landed; never bypass a review or branch protection. Run the repo's gates once on the "
                    "combined result and revert any branch that broke them; return gates 'pass' only when they pass "
                    "on the final commit, and that commit as its full SHA (never a branch name). Return the landed "
                    f"and not-landed finding ids. Fixes: {[{'id': f['id'], 'fix': f['fix']} for f in ready]}",
                    label=f"land:{k}", model=m.get("strong"), cwd=repo, schema=LAND,
                )
                land = land if isinstance(land, dict) else {}
                ok = land.get("gates") == "pass" and _sha(land.get("commit"))
                why = None if ok else ("landing named no full commit SHA" if land.get("gates") == "pass"
                                       else f"post-land gates did not pass on {land_branch}")
                state = reduce(state, {"type": "land", "ok": ok, "commit": land.get("commit"),
                                       "landed": land.get("landed") or [], "why": why})

        recheck = schedule(state, fix_loop, paths)["recheck"]
        if recheck:
            ctx.phase("Revalidate")
            b = state["build"]
            jobs = [(j, mode_of.get(j, default_mode) if steps is None else f"changed-only({steps}) against {b}")
                    for j, steps in recheck.items()]
            for path, reply in await run_lanes(jobs, f"revalidate:{k}", b):
                state = reduce(state, event_for(path, b, reply, dict(jobs)[path]))

    ctx.phase("Report")
    result = summarize(state, paths)
    f = result["findings"]
    rep = await ctx.agent(
        f"Write the single campaign report per the 'Report' section of {skill} to {report_path}. "
        f"Per-journey final state {result['per_journey']}; fixed {f['fixed']}; still open {f['open']}; "
        f"gaps, findings left unresolved and why {f['gaps']}; reopened after a fix, because a later build showed "
        f"them again {f['reopened']}; product questions needing a decision {f['product_questions']}; iterations "
        f"used {result['iterations']}; stop reason {result['hard_stop']}; failed steps {f['errors']}; every raw "
        f"validator finding, with its journey and build {f['raw']}; stale findings from runs on another build, "
        f"not acted on {f['stale']}. Account for each raw finding that no deduped id covers. Say what was not "
        f"covered and why. Commit the journeys dir per {convention}. "
        "Return path: the report path, and commit: the full SHA of the commit that holds it.",
        label="report", model=m.get("cheap"), cwd=repo,
        schema={"type": "object", "properties": {"path": {"type": "string"}, "commit": {"type": "string"}},
                "required": ["path", "commit"]},
    )
    result["report"] = rep
    if not _report_written(rep):
        # Every mode ends with its report. Without one the run fails; the findings ride in the error.
        raise RuntimeError(f"report not written to {report_path}: report agent returned {rep!r}; "
                           f"run state {result!r}")
    return result
