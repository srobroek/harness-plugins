---
description: "Standard-tier Beads hygiene auditor: judges closure, hierarchy or dependency candidates read-only; returns findings JSON."
x-omp-shell: "it reads the ledger with bd read verbs and checks PRs with gh reads"
mode: subagent
hidden: true
steps: 60
request:
  headers:
    x-opencode-model-role: standard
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
