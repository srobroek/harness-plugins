---
description: "Strong-tier Beads hygiene auditor: checks a ledger subtree against its spec read-only; returns findings JSON."
x-omp-shell: "it reads the ledger with bd read verbs and checks PRs with gh reads"
mode: subagent
hidden: true
steps: 80
request:
  headers:
    x-opencode-model-role: strong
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
