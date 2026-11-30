<!-- Vendored from pbakaus/impeccable skill-v4.12.0 (Apache-2.0) and modified by the design plugin; see NOTICE. Written by scripts/vendor-impeccable.ts; do not edit. -->

# /impeccable hooks

The design plugin does not install impeccable's automatic detector hook on this harness. The
hook would run this skill's launcher after every UI file edit; the plugin runs the detector on
request instead.

## Scan route

Once the changed UI is finished, run the `design_impeccable_scan` tool on the changed files
or the served URL, or `<skill-base-dir>/scripts/impeccable detect --json <targets>`. Treat
its findings as a corroborating signal and confirm each one on the rendered surface.

Neither route downloads unasked. The tool runs the impeccable on `PATH`. Without it, on
OpenCode it uses an engine cached in `~/.impeccable`, or refuses at once and never downloads;
on pi it asks before npx fetches impeccable, and refuses when the session cannot ask. The
launcher uses the engine on `PATH` or in `~/.impeccable` and downloads one only with
`IMPECCABLE_ALLOW_DOWNLOAD=1`.

## Routing

The first argument is the action. Defaults to `status`.

| Action | What to do |
|---|---|
| `status` | Say the design plugin wires no hook here, then run `<skill-base-dir>/scripts/impeccable hooks status` and print its output for the detector ignores. |
| `on` | Do not run `hooks on` and do not edit harness settings. Say the plugin has no per-edit hook here and name the scan route above. |
| `off`, `reset` | Run `<skill-base-dir>/scripts/impeccable hooks <action>` and print its output. |
| `ignore-rule`, `ignore-file`, `ignore-value` | Run `<skill-base-dir>/scripts/impeccable hooks <action> [args...]` and print its output. These edit the detector ignores in `.impeccable/config.json`, which `design_impeccable_scan` and manual `detect` runs read too; add `--local` only when the user asks for a private exception. |

When the launcher exits 127, the engine is missing: report it and its install,
`mise use -g npm:impeccable`, and do not rerun it with `IMPECCABLE_ALLOW_DOWNLOAD=1` unless the user agrees.
