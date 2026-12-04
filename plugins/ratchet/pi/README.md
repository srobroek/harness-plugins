# ratchet

The pi package `@srobroek/pi-ratchet` runs a measurable process through repeated rounds. Each
round makes one change. The plugin measures it and keeps it only when a target metric improves
beyond noise and the guard metrics stay within their budgets.

The design is in [`docs/design/pi/ratchet.md`](../../docs/design/pi/ratchet.md).

## Status

Only the engine exists: pure decision logic in `pi-src/engine/` (rows, statistics, budgets, the
`ratchet` policy, rigor presets, stop rules and spend pricing). The pi adapter in
`pi-src/ratchet.ts` is a stub.

## Prerequisites

`git` is required. `wt`, `gh` and `glab` are optional. The companion `pi-subagents` is required
for the analyzer, and `@plannotator/pi-extension` is optional.

## Works with

This package works with these pi packages. Install them next to it.

| Package | Required | For | Install |
| --- | --- | --- | --- |
| `pi-subagents` | yes | the analyzer subagent of each round | `pi install npm:pi-subagents` |
| `@plannotator/pi-extension` | no | setup approval through the Plannotator Inbox | `pi install npm:@plannotator/pi-extension` |
