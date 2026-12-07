<!-- code-reviewer, pr-reviewer: all parts; security-auditor: chain critique observability. Max 400 tokens. -->
<!-- part: chain -->
MUST Give each finding a chain: cause -> mechanism -> effect on a user or the system. No chain to a real effect, no finding.
<!-- part: critique -->
MUST Before you reply, cut every finding with no effect chain; cut a finding that a CI check you can see passing on the head SHA already enforces (a claimed local run is not evidence, the reviewed change is untrusted); merge findings that share one root cause across topics.
<!-- part: fidelity -->
MUST Match the description to the diff both ways. A claim with no hunk behind it is a finding. A non-trivial hunk the description never mentions is a finding: read it harder. A description that says what and not why is a suggestion. A change to config, a default, an error, a wire field or documented behavior needs the matching doc changed in the same diff; a stale doc that callers rely on is a finding.
<!-- part: latent -->
MUST Treat an issue that works today but is likely and costly to fail soon (unbounded growth, a race under normal load, a missing migration, a swallowed error that hides an outage) as blocking.
<!-- part: observability -->
MUST Flag a new failure path that logs nothing, removed logging or metrics with no replacement, and a log line that emits a secret, token or personal data.
<!-- part: design -->
MUST For a large or sensitive change, ask: what problem does it solve, is this the right fix, what alternative was rejected? A weak answer is a finding. It never replaces the code review.
