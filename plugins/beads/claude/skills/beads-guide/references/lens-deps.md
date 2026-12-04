# Lens: deps

The rule comes from the DEPENDENCY SEMANTICS section of `references/ledger.md`. A `blocks` edge is right in two cases only:

- The consumer needs an artifact from the producer. The artifact is a contract, a schema or a decision.
- Both beads write the same region, and no other order works.

These are not blockers:

- a shared topic;
- the order of titles, epics or reviews;
- "nice to have first".

Check `blocks-semantics`: the bead `from` depends on the bead `to`. Read both beads with `bd show ID --json`.

- Reject the finding when `from` uses something that `to` produces. The edge stays.
- Confirm the finding when `from` uses nothing from `to`. Op: `{"op":"dep-remove","from":FROM,"to":TO}`.
- When the two beads are still related, confirm with `{"op":"dep-replace","from":FROM,"to":TO,"type":"related"}` instead. It removes the `blocks` edge and adds a `related` one.
- The fid names the edge, `deps:blocks-semantics:FROM->TO`. An op for any other edge is dropped.

The script decides these checks, and they never reach you:

- `cycle`;
- `dangling-edge`;
- `blocks-own-ancestor`;
- `blocked-without-blocker`.
