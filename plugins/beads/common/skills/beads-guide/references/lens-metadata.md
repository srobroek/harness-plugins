# Lens: metadata

Check `no-agent-routing`: an open work bead without `execution_agent_type`. Pick from the AGENT ROUTING list of `references/ledger.md`, applied to this bead alone:
- `implementer-high`: unknown root cause, concurrency or data integrity, a contract other modules consume, numeric precision, or acceptance that needs a design decision;
- `implementer`: every other bead that edits files (the default);
- `researcher`: answers a question with no product-code edits;
- `operator`: runs one exact, known command or a bounded mechanical step.

Confirm with `{"op":"set-metadata","id":ID,"key":"execution_agent_type","value":"<agent>"}`.

Decided checks that never reach you: `no-acceptance`, `no-git-anchor`, `pr-without-merge-sha`, `lint-missing-sections`. They are reported without a fix, since only the author can write acceptance.
