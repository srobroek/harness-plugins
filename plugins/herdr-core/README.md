# herdr-core

The pi package `@srobroek/pi-herdr-core` adds an `hc` inspector to
[pi-subagents](https://github.com/nicobailon/pi-subagents). With it, the pi-subagents
`inspector.open` action works in Herdr desktop and other
[hc](https://herdr.dev) (herdr-core) terminals. Before this package, the action reported
"No inspector plugin is available" there. The built-in Herdr inspector needs the Herdr
TUI (`HERDR_ENV=1`), and hc terminals set only `HC_TERMINAL_ID`.

## Install

```sh
pi install npm:@srobroek/pi-herdr-core
```

The package needs pi-subagents and `hc` on `PATH`. It has no settings.

## How it works

- At each session start, the extension registers an inspector named `hc` through the
  pi-subagents `pi-subagents:inspector-register:v1` event. pi-subagents tries its
  built-in Herdr, Ghostty and tmux inspectors first, so it uses `hc` only when none of
  them applies.
- The inspector is available when `HC_TERMINAL_ID` is set.
- The first `inspector.open` starts one side terminal, named
  `pi-inspect-<parent terminal>`, with `hc run --bg`.
- The side terminal gets the parent's `herdr.space` and `herdr.tab` labels, so Herdr
  desktop shows it as a pane in the parent's tab. Without those labels, it is a child
  terminal of the parent.
  Use `hc attach pi-inspect-<parent terminal>` to show it.
- The side terminal runs a small loop that starts the pi-subagents inspector runner for
  the target in `~/.local/state/pi-herdr-core/inspect-<name>.json`
  (`$XDG_STATE_HOME/pi-herdr-core` when `XDG_STATE_HOME` is set).
- Another `inspector.open`, for any run or child, rewrites that file. The loop stops the
  current runner and starts the new one in the same pane.
- `inspector.status` reports whether the side terminal still shows that run.
- `inspector.close` ends the side terminal only while it shows that run. The subagent
  keeps running. Ctrl+C in the pane also closes it.
- The steer and stop controls in the pane follow the pi-subagents authority policy,
  like the other inspectors.

## Remote machines

hc runs each command on the core of the machine it runs on. A pi session on a remote hc
machine (`hc machine add`) therefore opens its side terminal on that machine. That
terminal gets the remote parent's labels, so Herdr desktop shows it next to the parent.
The remote machine needs `hc`, node and pi-subagents. `herdr-app` is not used.

## Limits

- hc cannot focus a pane, so `focus: true` is reported but ignored. Click the pane to
  type in it.
- Each pi session has one side terminal. To watch two runs side by side, run
  `inspector.command` and start the printed command in another terminal.
