META = {
    "name": "design-review",
    "description": (
        "Per rendered surface: measured evidence, a visual critique and a WCAG audit in parallel, "
        "a reconcile by another model family, then an optional single-writer fix of MAJOR findings "
        "and a recheck on fresh evidence"
    ),
    "phases": [
        {"title": "Evidence"},
        {"title": "Critique"},
        {"title": "Reconcile"},
        {"title": "Tweak"},
        {"title": "Recheck"},
    ],
}

# The skill (commands/design-review.md) starts this run with workflow_run(source=<this file>, args=...).
# args: pkg_root (the installed pi-design directory), surfaces [{url, changed_paths}], widths,
# token_paths, detector_json, fix (JSON boolean, default false), repo_dir, models {strong, cheap, review}.
# The skill keeps the dev server, the impeccable scan consent and every human gate; no step here asks a person.
# Review steps run per surface in parallel and never write. Fixes run after every review is in: the MAJOR
# findings of all surfaces are deduplicated, grouped by UI unit, and handed to one writer per unit, ONE AT A
# TIME, because the surfaces share one checkout and ui-implementer accepts one unit per brief.
#
# Invariants (each has tests in pi-src/design-review-workflow.test.ts):
# - I1: the script uses only names Crew's sandbox provides (safe builtins, ctx, module-level helpers): no next,
#   no imports. The tests run it with only those builtins and scan every shipped copy.
# - I2: dedup never merges defects that differ in location or in kind, at any stage: two findings merge only
#   when every location field and every defect field they carry match; a finding missing either is kept on its
#   own. Location fields (selector, file, line, ...) are compared exactly, only trimmed: #nav and #Nav select
#   different elements. A writer batch groups one UI unit but lists each defect under its own id and tracks each one.
# - I3: a stage outcome is applied only when every item in it is fully applied: a writer batch is applied only on
#   verdict COMPLETE with every id it was sent listed as fixed. PARTIAL, BLOCKED, ESCALATE, no verdict, a failure
#   or no changes is kept as that unit's status with a reason naming the open ids, and is a gap on its surfaces.
#   is_fixed is the one place an id becomes fixed: the writer listed it, changed files that include the defect's
#   own file when it names one, and recheck_outcome passed it on every surface it was seen on; otherwise it stays
#   open. A recheck with any gap is incomplete, not rechecked.
# - I4: fixed needs positive proof, never the lack of a match. recheck_outcome passes an id only on an explicit,
#   measured PASS for that id from a recheck where no judge is unverified and no judge reports the id as anything
#   but PASS. (a) The PASS must name the defect's own element (role and accessible name) when the finding names one;
#   a PASS at another element never counts. (b) A measured value is present whenever it is not None: 0 and False
#   count. (c) Only a fresh finding of the same defect (tagged with the id, or untagged with no differing rule or
#   criterion) at that element, or at no element, holds it open; a finding tagged with another id is that defect.
#   Elements match by identity, never by selector text. Anything else keeps the id open with a reason that is a gap.

EVIDENCE = {
    "type": "object",
    "properties": {
        "reachable": {"type": "boolean"},
        "browser": {"type": "boolean"},
        "aria": {"type": "string"},
        "computed": {"type": "array"},
        "keyboard": {"type": "string"},
        "gaps": {"type": "array", "items": {"type": "string"}},
    },
    "required": ["reachable", "browser", "gaps"],
}

VERDICT = {
    "type": "object",
    "properties": {
        "verdict": {"type": "string"},
        "findings": {"type": "array", "items": {"type": "object"}},
        "checks": {"type": "array", "items": {"type": "object"}},
    },
    "required": ["verdict", "findings"],
}

CHANGED = {
    "type": "object",
    "properties": {
        "changed_files": {"type": "array", "items": {"type": "string"}},
        "fixed": {"type": "array", "items": {"type": "string"}},
        "verdict": {"type": "string"},
        "reason": {"type": "string"},
        "escalation": {"type": "string"},
    },
    "required": ["verdict", "changed_files", "fixed"],
}

UNVERIFIED = {"verdict": "unverified", "findings": []}

# Fields a reconciled finding may carry that name the thing to fix, in order of preference.
# The width, the measured value and the URL differ between routes for the same defect, so they are not part of it.
_WHERE = ("root_cause", "component", "selector", "element", "file", "location", "line", "lines")
_WHAT = ("rule", "criterion", "title", "issue", "summary")


def _act(root, name):
    return (
        f"Act as the agent defined in {root}/agents/{name}.md. Read it first and follow it. "
        "Its skills are installed; load them by name.\n"
    )


def _norm(v):
    return " ".join(str(v).lower().split())


def _exact(v):
    """A locator as reported, only trimmed: case and inner spacing can change what it selects."""
    return str(v).strip()


def _first(f, keys):
    for k in keys:
        if f.get(k):
            return _exact(f[k])
    return ""


def _fields(f, keys, form):
    return tuple((k, form(f[k])) for k in keys if f.get(k))


def _finding_key(f):
    """Every location and defect field the finding carries, or None when either side is empty.

    Two findings share a key only when they match on all of them, so a different selector or a different
    title under one component and rule stays a separate defect. An ambiguous finding is never merged.
    Locations are exact (trimmed); defect words are case- and space-folded, since they name no element.
    """
    where, what = _fields(f, _WHERE, _exact), _fields(f, _WHAT, _norm)
    return (where, what) if where and what else None


def dedupe_majors(reviewed):
    """MAJOR findings across surfaces, one entry per defect with its own id D<n>, each naming every URL it was seen on."""
    fixes, index = [], {}
    for s in reviewed:
        for f in ((s.get("merged") or {}).get("findings") or []):
            if not isinstance(f, dict) or f.get("rank") != "MAJOR":
                continue
            key = _finding_key(f)
            if key is not None and key in index:
                urls = fixes[index[key]]["urls"]
                if s.get("url") not in urls:
                    urls.append(s.get("url"))
                continue
            if key is not None:
                index[key] = len(fixes)
            fixes.append({"id": f"D{len(fixes) + 1}", "finding": f, "urls": [s.get("url")]})
    return fixes


def unit_batches(fixes):
    """One batch per UI unit (the finding's location); a finding with no location is a unit of its own."""
    batches, index = [], {}
    for n, fx in enumerate(fixes, 1):
        unit = _first(fx["finding"], _WHERE) or f"unlocated-{n}"
        if unit not in index:
            index[unit] = len(batches)
            batches.append({"unit": unit, "fixes": [], "urls": [], "status": "pending",
                            "changed_files": [], "claimed": [], "fixed": [], "open": []})
        b = batches[index[unit]]
        b["fixes"].append(fx)
        b["urls"].extend(u for u in fx["urls"] if u not in b["urls"])
    return batches


def fix_status(batches):
    """applied only when every batch is applied; any applied or partial work otherwise makes the run partial."""
    statuses = {b["status"] for b in batches}
    if statuses == {"applied"}:
        return "applied"
    if statuses == {"unverified"}:
        return "unverified"
    if statuses & {"applied", "partial", "unverified"}:
        return "partial"
    for s in ("failed", "escalated", "blocked", "unknown"):
        if s in statuses:
            return s
    return "no_changes"


def _touches(fx, changed):
    """The diff can reach the defect: some file changed, and the defect's own file when it names one.

    shortcut: only the finding's `file` field is checked; a component or selector is not mapped to a file.
    """
    own = _exact(fx["finding"].get("file") or "")
    return bool(changed) and (not own or own in changed)


def judge_batch(b, r):
    """Set b's status from the writer reply r. applied only on COMPLETE with every sent id claimed (I3).

    b["claimed"] is what the writer listed on a COMPLETE or PARTIAL reply whose changed files can touch it. Nothing
    is fixed yet: only confirm_fixes sets b["fixed"], through is_fixed, after the recheck.
    """
    unit = b["unit"]
    sent = [fx["id"] for fx in b["fixes"]]
    b["verdict"] = str(r.get("verdict") or "").strip().upper()
    b["changed_files"] = [_exact(f) for f in (r.get("changed_files") or [])]
    claimed = [str(i).strip() for i in (r.get("fixed") or [])]
    kind = b["verdict"].split()[0] if b["verdict"] else ""
    readable = kind in ("COMPLETE", "PARTIAL")
    b["claimed"] = [fx["id"] for fx in b["fixes"]
                    if readable and fx["id"] in claimed and _touches(fx, b["changed_files"])]
    b["fixed"] = []
    b["open"] = [i for i in sent if i not in b["claimed"]]
    why = r.get("escalation") or r.get("reason") or ""
    if kind == "ESCALATE":
        b["status"] = "escalated"
        b["reason"] = f"writer escalated {unit}: {why or b['verdict']}"
    elif kind == "BLOCKED":
        b["status"] = "blocked"
        b["reason"] = f"writer blocked on {unit}: {why or 'no reason given'}"
    elif kind not in ("COMPLETE", "PARTIAL"):
        b["status"] = "unknown"
        b["reason"] = f"writer for {unit} gave no COMPLETE or PARTIAL verdict ({b['verdict'] or 'none'}): not read as a fix"
    elif not b["changed_files"]:
        b["status"] = "no_changes"
        b["reason"] = f"writer made no changes for {unit}: its MAJOR findings stay unfixed"
    elif kind == "COMPLETE" and not b["open"]:
        b["status"] = "applied"
        return
    else:
        b["status"] = "partial"
        b["reason"] = f"writer {kind} on {unit}" + (f": {why}" if why else "")
    if b["open"]:
        b["reason"] += f"; still open: {b['open']}"
    if b["status"] != "partial" and b["changed_files"]:
        b["reason"] += f"; it still changed {b['changed_files']}"


def _element(v):
    """An element's identity as the judge names it (role and accessible name), case- and space-folded."""
    return _norm(v) if v else ""


def _present(v):
    """I4/(b): a measured value is present whenever it is not None; 0 and False are real values. A blank string is not."""
    return v is not None and not (isinstance(v, str) and not v.strip())


def _defect_id(v):
    """A D<n> id as tagged, or "" when the tag is no defect id."""
    s = str(v or "").strip()
    return s if s[:1] == "D" and s[1:].isdigit() else ""


_CODES = ("rule", "criterion")


def _same_defect(f, finding):
    """I2 at recheck: an untagged fresh finding is the same defect unless a rule or criterion code it shares differs.

    Titles and summaries are free words that a fresh judge rewords, so they never prove a different defect.
    """
    return all(_norm(f[k]) == _norm(finding[k]) for k in _CODES if f.get(k) and finding.get(k))


def recheck_outcome(fx, again):
    """I4, pure: (True, "") only on positive proof that defect fx is gone from this surface, else (False, reason).

    fx is {id, finding}. Proof is a check {id, result: PASS, element, measured} from a fresh judge on a recheck with
    no gap, where no judge's verdict is unverified and no judge checks the id as anything but PASS.
    (a) A PASS counts only for its own id at the defect's own element (role and accessible name) when the finding
        names one; a PASS at any other element never counts. With no element known, the PASSes must agree on one.
    (b) measured is present whenever it is not None: 0 and False are measurements.
    (c) A fresh finding holds the fix when it is tagged with this id, or when it is untagged, the same defect (I2:
        no shared rule or criterion differs) and at the defect's element or at no element. A finding tagged with
        another defect's id is that defect, never this one. A different selector is not a different element.
    """
    fid, finding = fx["id"], fx.get("finding") or {}
    target = _element(finding.get("element"))
    if not isinstance(again, dict) or again.get("status") != "rechecked":
        status = again.get("status") if isinstance(again, dict) else "missing"
        return False, f"{fid}: recheck {status or 'missing'}, not rechecked"
    passes, findings = set(), []
    for side in ("visual", "a11y"):
        v = again.get(side)
        if not isinstance(v, dict):
            return False, f"{fid}: recheck {side} judge gave no reply"
        if _norm(v.get("verdict") or "").startswith("unverified"):
            return False, f"{fid}: recheck {side} judge is unverified"
        for c in v.get("checks") or []:
            if not isinstance(c, dict) or str(c.get("id") or "").strip() != fid:
                continue
            result = str(c.get("result") or "").strip().upper()
            if result != "PASS":
                return False, f"{fid}: recheck {side} judge says {result or 'no result'}"
            where = _element(c.get("element"))
            if not _present(c.get("measured")) or not where:
                return False, f"{fid}: recheck {side} judge PASS names no measured value or element"
            if not target or where == target:
                passes.add(where)
        findings += [f for f in (v.get("findings") or []) if isinstance(f, dict)]
    if not passes:
        at = f" at {target}" if target else ""
        return False, f"{fid}: no recheck judge measured a PASS for it{at}"
    if len(passes) > 1:
        return False, f"{fid}: recheck judges passed it at different elements {sorted(passes)}"
    for f in findings:
        tag, where = _defect_id(f.get("id")), _element(f.get("element"))
        if tag == fid or (not tag and _same_defect(f, finding) and (not where or where in passes)):
            return False, f"{fid}: a fresh finding is still open at its element ({f.get('title') or f.get('rule') or where or 'no element'})"
    return True, ""


def is_fixed(fx, b, by_url):
    """I3/I4, the one predicate for fixed: claimed by the writer and recheck_outcome passed it on every surface it was seen on."""
    return fx["id"] in b.get("claimed", []) and all(recheck_outcome(fx, by_url.get(url))[0] for url in fx["urls"])


def _why_open(fx, by_url):
    return "; ".join(r for r in (recheck_outcome(fx, by_url.get(u))[1] for u in fx["urls"]) if r)


def confirm_fixes(batches, by_url):
    """Set every batch's fixed list from is_fixed; an applied batch with any unconfirmed claim becomes unverified."""
    for b in batches:
        b["fixed"] = [fx["id"] for fx in b["fixes"] if is_fixed(fx, b, by_url)]
        b["open"] = [fx["id"] for fx in b["fixes"] if fx["id"] not in b["fixed"]]
        unconfirmed = [i for i in b.get("claimed", []) if i not in b["fixed"]]
        if not unconfirmed:
            continue
        why = "; ".join(_why_open(fx, by_url) for fx in b["fixes"] if fx["id"] in unconfirmed)
        note = f"recheck did not confirm {unconfirmed} on {b['unit']} ({why}); still open: {b['open']}"
        if b["status"] == "applied":
            b["status"] = "unverified"
            b["reason"] = f"writer COMPLETE on {b['unit']} but {note}"
        else:
            b["reason"] = f"{b['reason']}; {note}" if b.get("reason") else note


def _args(ctx):
    a = ctx.args if isinstance(ctx.args, dict) else {}
    root = a.get("pkg_root")
    surfaces = a.get("surfaces")
    models = a.get("models") if isinstance(a.get("models"), dict) else {}
    missing = [k for k in ("strong", "cheap", "review") if not models.get(k)]
    if not root or not surfaces or missing:
        raise ValueError(f"design-review needs pkg_root, surfaces and models; missing models: {missing}")
    if not isinstance(surfaces, list) or not all(isinstance(s, dict) and s.get("url") for s in surfaces):
        raise ValueError("design-review surfaces must be a list of {url, changed_paths} objects")
    fix = a.get("fix", False)
    if fix is None:
        fix = False
    if not isinstance(fix, bool):
        raise ValueError(f"design-review fix must be a JSON boolean (true or false), got {fix!r}")
    return a, root, surfaces, models, fix


async def workflow(ctx):
    a, root, surfaces, models, fix = _args(ctx)
    widths = a.get("widths") or [1440, 768, 375]
    repo = a.get("repo_dir")
    skills = f"{root}/skills"

    async def collect(url, phase, tag):
        r = await ctx.agent(
            f"Follow {skills}/ui-review/SKILL.md and {skills}/design-evidence/SKILL.md on {url} at widths {widths}, "
            "one width at a time. Use the package's browser tool. If no browser tool is available, set browser false "
            "and name it in gaps; never report a pass you did not measure. Do not edit files. Return the ARIA "
            "snapshot summary, the computed values you read and the keyboard walk.",
            label=f"evidence{tag}:{url}",
            phase=phase,
            model=models["cheap"],
            cwd=repo,
            schema=EVIDENCE,
        )
        return r if r and r.get("reachable") else None

    def measured_gaps(r, prefix):
        gaps = [f"{prefix}{g}" for g in (r.get("gaps") or [])]
        if not r.get("browser"):
            gaps.append(f"{prefix}no browser: nothing was measured")
        return gaps

    async def evidence(s):
        r = await collect(s.get("url"), "Evidence", "")
        if not r:
            raise ValueError(f"surface unreachable: {s.get('url')}")
        return {**s, "evidence": r, "gaps": measured_gaps(r, "")}

    def brief(s, changed, ev, prior):
        ask = ""
        if prior:
            ask = (f" Defects under recheck, each with its id: {prior}. For each one in your domain, add to checks "
                   "{id, result, element, measured}: result PASS only when you measured it gone, FAIL when it is still "
                   "there, UNVERIFIED when you could not measure it; element is the element's role and accessible name "
                   "from the ARIA snapshot; measured is the value you read. Report every one still present as a "
                   "finding whose id field is that id.")
        return (
            f"Brief: URL {s.get('url')}; changed paths {changed}; widths {widths}; tokens {a.get('token_paths')}; "
            f"detector {a.get('detector_json')}; measured evidence {ev}.{ask} Give every finding an element field: the "
            "element's role and accessible name from the ARIA snapshot. Do not edit files."
        )

    async def judge(s, changed, ev, tag, phase, prior=None):
        url = s.get("url")
        text = brief(s, changed, ev, prior)
        crit, aud = await ctx.parallel([
            lambda: ctx.agent(_act(root, "design-critic") + text, label=f"critic{tag}:{url}", phase=phase,
                              model=models["strong"], cwd=repo, schema=VERDICT),
            lambda: ctx.agent(_act(root, "a11y-auditor") + text, label=f"a11y{tag}:{url}", phase=phase,
                              model=models["strong"], cwd=repo, schema=VERDICT),
        ])
        failed = [name for name, v in (("critic", crit), ("a11y", aud)) if not v]
        return crit or UNVERIFIED, aud or UNVERIFIED, failed

    async def critique(s):
        visual, a11y, failed = await judge(s, s.get("changed_paths"), s.get("evidence"), "", "Critique")
        gaps = s["gaps"] + [f"{name} failed: no verdict, that side is unverified" for name in failed]
        return {**s, "visual": visual, "a11y": a11y, "gaps": gaps}

    async def reconcile(s):
        url = s.get("url")
        r = await ctx.agent(
            "Reconcile two design review reports. Merge two findings only when they name the same component and "
            "the same defect; keep every distinct defect as its own finding, with its rule or title. Keep the accessibility "
            "verdict apart from the visual verdict. Mark each finding measured or unverified, give its width and "
            "measured value, name the component or selector at fault as root_cause, copy every selector, element, file and "
            "location exactly as reported (case included, never folded), rank it MAJOR or MINOR, "
            f"worst first. An unverified side stays unverified. Visual: {s.get('visual')} "
            f"Accessibility: {s.get('a11y')}",
            label=f"reconcile:{url}",
            phase="Reconcile",
            model=models["review"],
            schema=VERDICT,
        )
        if not r:
            return {**s, "merged": None, "gaps": s["gaps"] + ["reconcile failed: findings unknown, not fixed"]}
        return {**s, "merged": r}

    # Read-only review: surfaces run in parallel and never write.
    out = await ctx.pipeline(surfaces, evidence, critique, reconcile)
    reviewed = [r for r in out if r]
    dropped = [s.get("url") for s, r in zip(surfaces, out) if not r]

    # One writer per UI unit, one at a time: every surface shares repo_dir, and ui-implementer takes one unit.
    result_fix = {"status": "off", "changed_files": [], "fixed": [], "fixes": [], "batches": [], "gaps": []}
    if fix:
        fixes = dedupe_majors(reviewed)
        batches = unit_batches(fixes)
        result_fix["fixes"] = fixes
        result_fix["batches"] = batches
        if not fixes:
            result_fix["status"] = "nothing_to_fix"
        else:
            ctx.phase("Tweak")
            broken = None
            for b in batches:
                unit = b["unit"]
                b["open"] = [fx["id"] for fx in b["fixes"]]
                if broken:
                    b["status"] = "not_run"
                    b["reason"] = f"writer for {unit} not run: the writer for {broken} failed, checkout may be partly changed"
                    continue
                r = await ctx.agent(
                    _act(root, "ui-implementer")
                    + f"This brief is one UI unit: {unit}. Fix only these MAJOR findings in it, using the project's "
                    f"tokens {a.get('token_paths')}. Each has an id and names the URLs it was seen on; each is its own "
                    "defect, so do not fold two into one. Touch nothing else. If the fix needs more than this unit, a "
                    "new token or a design direction, return verdict ESCALATE with the reason in escalation. Return "
                    "verdict COMPLETE only when every finding below is fixed; PARTIAL when some stay open, BLOCKED when "
                    "you could not work, each with the reason in reason. Return the files you changed, and in fixed "
                    f"the ids of the findings you fully fixed. Findings: {b['fixes']}",
                    label=f"tweak:{unit}",
                    phase="Tweak",
                    model=models["strong"],
                    cwd=repo,
                    schema=CHANGED,
                )
                if not r:
                    b["status"] = "failed"
                    b["reason"] = f"implementer failed for {unit}: no result, files may be partly changed"
                    broken = unit
                    continue
                judge_batch(b, r)

    def applied_changes(url):
        """Files any writer changed for url, whatever its verdict; empty means nothing to recheck there."""
        files = []
        for b in result_fix["batches"]:
            if url in b["urls"]:
                files.extend(f for f in b["changed_files"] if f not in files)
        return files

    async def recheck(s):
        changed = applied_changes(s.get("url"))
        if not changed:
            return {"status": "skipped"}
        fresh = await collect(s.get("url"), "Recheck", ":recheck")
        if not fresh:
            return {"status": "failed", "gaps": ["recheck failed: fresh evidence after the fix could not be collected"]}
        gaps = measured_gaps(fresh, "recheck evidence: ")
        url = s.get("url")
        # Only what names the defect: its pre-fix measurement stays out, so the judges measure fresh.
        prior = [{"id": fx["id"], **{k: fx["finding"][k] for k in _WHERE + _WHAT if fx["finding"].get(k)}}
                 for b in result_fix["batches"] for fx in b["fixes"] if url in fx["urls"]]
        visual, a11y, failed = await judge(s, changed, fresh, ":recheck", "Recheck", prior)
        gaps += [f"recheck {name} failed: no verdict, the fix is unverified" for name in failed]
        return {"status": "incomplete" if gaps else "rechecked", "gaps": gaps,
                "evidence": fresh, "visual": visual, "a11y": a11y}

    rechecks = await ctx.parallel([(lambda s=s: recheck(s)) for s in reviewed]) if reviewed else []

    confirm_fixes(result_fix["batches"], {r.get("url"): again for r, again in zip(reviewed, rechecks)})
    if result_fix["batches"]:
        for b in result_fix["batches"]:
            result_fix["changed_files"].extend(f for f in b["changed_files"] if f not in result_fix["changed_files"])
            result_fix["fixed"].extend(b["fixed"])
            if b.get("reason"):
                result_fix["gaps"].append(b["reason"])
        result_fix["status"] = fix_status(result_fix["batches"])

    done = []
    for r, again in zip(reviewed, rechecks):
        gaps = list(r.get("gaps") or [])
        for b in result_fix["batches"]:
            if b.get("reason") and r.get("url") in b["urls"]:
                gaps.append(b["reason"])
        if again is None:
            again = {"status": "failed", "gaps": ["recheck failed: no result"]}
        gaps.extend(again.get("gaps") or [])
        merged = r.get("merged")
        done.append({
            "url": r.get("url"),
            "visual_verdict": (r.get("visual") or {}).get("verdict"),
            "a11y_verdict": (r.get("a11y") or {}).get("verdict"),
            "reconciled": merged is not None,
            "findings": (merged or {}).get("findings") or [],
            "gaps": gaps,
            "recheck": again,
        })
    ctx.log(f"{len(done)} surfaces reviewed, {len(dropped)} dropped, fix {result_fix['status']}")
    return {"surfaces": done, "dropped": dropped, "fix": result_fix}
