# Lens: hierarchy

Rules:

- An epic that ships as more than one change has features. Its tasks sit under the feature that they serve.
- A task-sized epic keeps its tasks directly.
- Only an epic or a feature is a parent. A work bead under a task or bug is misplaced.

Checks:
- `no-parent`: an open work bead outside any epic. Read the open containers (`bd list --type epic --json`, `--type feature`). Confirm with `{"op":"set-parent","id":ID,"value":"<container id>"}` when one container clearly owns the work (its title or acceptance covers it). Prefer the most specific feature. Reject when the bead is a standalone chore that needs no epic.
- `placement`: `structural: true` means a misplaced bead. Its parent is a work bead, or an epic whose other children are features. `better_match` lists containers whose wording fits the bead better. When it names an epic, check the features under that epic too. Confirm with set-parent only when the bead serves the other container's acceptance and not the current one's. Otherwise reject.
- `flat-epic`: an epic with six or more tasks and no features. Confirm without an op when the tasks fall into separately shipped changes; name the proposed features. Reject when they are one change.
