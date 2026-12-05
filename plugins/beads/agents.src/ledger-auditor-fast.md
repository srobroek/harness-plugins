---
description: "Cheap-tier Beads hygiene auditor: judges one lens's candidates (status, stale, metadata, duplicates) read-only; returns findings JSON."
x-omp-shell: "it reads the ledger with bd read verbs and checks PRs with gh reads"
mode: subagent
hidden: true
steps: 40
request:
  headers:
    x-opencode-model-role: cheap
permissions:
  - action: "*"
    resource: "*"
    effect: deny
  - action: read
    resource: "*"
    effect: allow
  - action: read
    resource: "*.env"
    effect: ask
  - action: read
    resource: "*.env.*"
    effect: ask
  - action: grep
    resource: "*"
    effect: allow
  - action: glob
    resource: "*"
    effect: allow
  - action: skill
    resource: "beads-*"
    effect: allow
  # {{rules read-only-shell}}
  - action: external_directory
    resource: "*"
    effect: ask
---

{{include shared/ledger-auditor}}
