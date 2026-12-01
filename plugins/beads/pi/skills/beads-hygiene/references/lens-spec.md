# Lens: spec

You get one candidate for each top-level open epic or feature in the slice. Its `evidence` has three lists:

- `sources`: spec files that the beads link and that exist;
- `missing_sources`: linked paths that do not exist;
- `children`: the bead ids in the subtree.

Read the sources in this order:

1. the files in `sources`;
2. `specs/<feature>/spec.md`, `plan.md` and `tasks.md`, when the epic names a speckit feature;
3. the epic's own description, design and acceptance.

List the numbered requirements of the spec, or its headed items. Then read the subtree in `slice.jsonl`. Use `bd show ID --json` for a bead that the file lacks.

Report each problem as an extra finding. Give it `fid` null, `lens` "spec", a `check`, and `evidence` that quotes the spec line. Its `id` is the bead it concerns; for a gap, use the epic. The checks are:

- `uncovered`: no bead covers a requirement. Name the requirement.
- `unspecced`: a bead serves no requirement.
- `drift`: a bead's acceptance contradicts or weakens its requirement. Quote both.
- `closed-unmet`: a bead is closed, but its requirement is unmet.
- `missing-spec-file`: one entry of `missing_sources`.

These findings carry no op. Then give a verdict on the candidate itself:

- `confirm` when you found a problem;
- `reject` when the subtree matches the spec;
- `uncertain` when the only source is the bead text and it names no requirements.
