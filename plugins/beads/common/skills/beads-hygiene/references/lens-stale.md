# Lens: stale

Each candidate is idle past its threshold. The threshold is in `evidence`. The script decides `lease-expired`, so it never reaches you.

- `idle-in-progress`: look for recent work in the comments (`bd show ID`), on a live branch or in an open PR. Confirm when you find none within the threshold. Op: `{"op":"update","id":ID,"fields":{"status":"open","assignee":""}}`. This op reclaims the bead.
- `idle-blocked`: confirm. Op: none. Name the blocker and what would unblock it. When the bead has no open blocker, say so. The deps lens owns that case.
- `idle-open`: age alone does not justify a close. Confirm with a close op only when other work replaced the bead: a later bead, a merge or a decision. Cite it. Otherwise reject. Use `uncertain` when the evidence does not settle it.
