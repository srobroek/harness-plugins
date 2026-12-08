# shell-audit

The pi package `@srobroek/pi-shell-audit` logs each `bash` tool call to Kiro Crew's
`audit.log`. It ports Crew's default `postToolUse` shell audit hook, which pi does not
run: Crew copies that hook into every kiro-cli agent spec, and pi never reads the spec.

## Install

```sh
pi install npm:@srobroek/pi-shell-audit
```

It has no settings.

## How it works

- It runs only under Kiro Crew: when `KIROCREW_SESSION_KEY` or `KIROCREW_HOME` is set.
  A plain pi session writes nothing.
- After each `bash` call (pi's `tool_result` event), it appends one line to
  `${KIROCREW_HOME:-$HOME/.kiro/crew}/audit.log`. It creates the file with mode 0600.
- The line keeps the Crew hook's shape: `<UTC second>Z BASH: <payload JSON>`, with CR
  and LF removed. The payload is
  `{"hook_event_name":"postToolUse","cwd":…,"tool_name":"execute_bash","is_error":…}`.
  It leaves out the command and the tool output that kiro-cli's payload carried, because a
  command can hold an inline secret.
- A failed write is dropped, as the shell hook's was. It never fails the tool call.
- Commands a person runs with `!` (pi's `user_bash`) are not logged, as under kiro-cli.
