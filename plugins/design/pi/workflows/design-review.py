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
# findings of all surfaces are deduplicated and handed to ONE writer, because the surfaces share one checkout.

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
    },
    "required": ["verdict", "findings"],
}

CHANGED = {
    "type": "object",
    "properties": {
        "changed_files": {"type": "array", "items": {"type": "string"}},
        "fixed": {"type": "array", "items": {"type": "string"}},
    },
    "required": ["changed_files"],
}

UNVERIFIED = {"verdict": "unverified", "findings": []}

# Fields a reconciled finding may carry that name the thing to fix, in order of preference.
# The width, the measured value and the URL differ between routes for the same defect, so they are not part of it.
_WHERE = ("root_cause", "component", "selector", "element", "file")
_WHAT = ("rule", "criterion", "title", "issue", "summary")


def _act(root, name):
    return (
        f"Act as the agent defined in {root}/agents/{name}.md. Read it first and follow it. "
        "Its skills are installed; load them by name.\n"
    )


def _norm(v):
    return " ".join(str(v).lower().split())


def _finding_key(f):
    where = [_norm(f[k]) for k in _WHERE if f.get(k)]
    what = [_norm(f[k]) for k in _WHAT if f.get(k)]
    if where or what:
        return (where[0] if where else "", what[0] if what else "")
    rest = sorted((k, _norm(v)) for k, v in f.items() if k not in ("url", "width", "measured", "value"))
    return ("", repr(rest))


def dedupe_majors(reviewed):
    """MAJOR findings across surfaces, one entry per root cause, each naming every URL it was seen on."""
    fixes, index = [], {}
    for s in reviewed:
        for f in ((s.get("merged") or {}).get("findings") or []):
            if not isinstance(f, dict) or f.get("rank") != "MAJOR":
                continue
            key = _finding_key(f)
            if key in index:
                urls = fixes[index[key]]["urls"]
                if s.get("url") not in urls:
                    urls.append(s.get("url"))
                continue
            index[key] = len(fixes)
            fixes.append({"finding": f, "urls": [s.get("url")]})
    return fixes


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

    async def evidence(s):
        r = await collect(s.get("url"), "Evidence", "")
        if not r:
            raise ValueError(f"surface unreachable: {s.get('url')}")
        return {**s, "evidence": r, "gaps": list(r.get("gaps") or [])}

    def brief(s, changed, ev):
        return (
            f"Brief: URL {s.get('url')}; changed paths {changed}; widths {widths}; tokens {a.get('token_paths')}; "
            f"detector {a.get('detector_json')}; measured evidence {ev}. Do not edit files."
        )

    async def judge(s, changed, ev, tag, phase):
        url = s.get("url")
        text = brief(s, changed, ev)
        crit, aud = await ctx.parallel([
            lambda: ctx.agent(_act(root, "design-critic") + text, label=f"critic{tag}:{url}", phase=phase,
                              model=models["strong"], cwd=repo, schema=VERDICT),
            lambda: ctx.agent(_act(root, "a11y-auditor") + text, label=f"a11y{tag}:{url}", phase=phase,
                              model=models["strong"], cwd=repo, schema=VERDICT),
        ])
        return crit or UNVERIFIED, aud or UNVERIFIED

    async def critique(s):
        visual, a11y = await judge(s, s.get("changed_paths"), s.get("evidence"), "", "Critique")
        return {**s, "visual": visual, "a11y": a11y}

    async def reconcile(s):
        url = s.get("url")
        r = await ctx.agent(
            "Reconcile two design review reports. Merge findings with one root cause. Keep the accessibility "
            "verdict apart from the visual verdict. Mark each finding measured or unverified, give its width and "
            "measured value, name the component or selector at fault as root_cause, rank it MAJOR or MINOR, "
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

    # One writer per checkout: every surface shares repo_dir, so the deduplicated fixes go to one agent.
    result_fix = {"status": "off", "changed_files": [], "fixed": [], "fixes": []}
    if fix:
        fixes = dedupe_majors(reviewed)
        result_fix["fixes"] = fixes
        if not fixes:
            result_fix["status"] = "nothing_to_fix"
        else:
            ctx.phase("Tweak")
            r = await ctx.agent(
                _act(root, "ui-implementer")
                + f"Fix only these MAJOR findings, using the project's tokens {a.get('token_paths')}. Each names "
                "the URLs it was seen on; one root cause gets one change. Touch nothing else. Return the files "
                f"you changed and the findings you fixed. Findings: {fixes}",
                label="tweak",
                phase="Tweak",
                model=models["strong"],
                cwd=repo,
                schema=CHANGED,
            )
            if not r:
                result_fix["status"] = "failed"
                result_fix["error"] = "implementer failed: no result, files may be partly changed"
            else:
                result_fix["changed_files"] = r.get("changed_files") or []
                result_fix["fixed"] = r.get("fixed") or []
                result_fix["status"] = "applied" if result_fix["changed_files"] else "no_changes"

    touched = set()
    for f in result_fix["fixes"]:
        touched.update(f["urls"])

    async def recheck(s):
        if result_fix["status"] != "applied" or s.get("url") not in touched:
            return {"status": "skipped"}
        fresh = await collect(s.get("url"), "Recheck", ":recheck")
        if not fresh:
            return {"status": "failed", "gap": "fresh evidence after the fix could not be collected"}
        visual, a11y = await judge(s, result_fix["changed_files"], fresh, ":recheck", "Recheck")
        return {"status": "rechecked", "evidence": fresh, "visual": visual, "a11y": a11y}

    rechecks = await ctx.parallel([(lambda s=s: recheck(s)) for s in reviewed]) if reviewed else []

    done = []
    for r, again in zip(reviewed, rechecks):
        gaps = list(r.get("gaps") or [])
        if result_fix["status"] == "failed" and r.get("url") in touched:
            gaps.append(result_fix["error"])
        if again is None:
            again = {"status": "failed", "gap": "recheck failed: no result"}
        if again.get("status") == "failed":
            gaps.append(again["gap"])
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
