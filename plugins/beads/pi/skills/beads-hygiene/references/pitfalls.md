# Beads hygiene pitfalls

## The scan read another repository's ledger

- **Symptom:** `store` in the scan output is not the `.beads` of the repository you meant, or the slice holds ids with an unexpected prefix.
- **Cause:** `bd` resolves `BEADS_DIR` before the working directory. A harness that pins the session's store exports it into every shell, so a scan run from a scratch or fixture repository still reads the pinned ledger.
- **Fix:** Compare `store` with `bd where`. For another repository, run the scan with `BEADS_DIR` and `HARNESS_BEADS_PIN` unset (`env -u BEADS_DIR -u HARNESS_BEADS_PIN python3 hygiene.py scan ...`) from that repository's root.

## A check found nothing in a ledger that has the defect

- **Symptom:** `bd find-duplicates` or `bd dep cycles` output is empty although a known duplicate, cycle or block on an ancestor exists; the scan shows no `duplicates:similar`, `deps:cycle` or `deps:blocks-own-ancestor` candidate.
- **Cause:** bd 1.3.4 refuses cycles and ancestor blocks at write time (`bd import` skips them with a warning), so only older ledgers hold them. `bd duplicates` matches identical content only; similar titles go through `bd find-duplicates` at its 0.5 threshold.
- **Fix:** Check the scan's `warnings` for a failed bd command first. For a known pair, run `bd find-duplicates --threshold 0.3` and compare.
