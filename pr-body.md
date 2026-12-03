Quote the `IdentityAgent` value in the ssh calls of remote-workers and safety child-gates. On macOS the 1Password socket path contains spaces, and ssh splits `-o` values on whitespace. It exited 255 with "keyword identityagent extra arguments at end of line".

A small `identityAgentArgs(sock)` helper in each transport emits `IdentityAgent="<sock>"`. It returns no argument when the socket is empty or contains a quote, backslash or newline. Tests cover spaces, unsafe characters, an absent socket and a real `ssh -G` round trip.

pi-subagents has the same bug at `src/runs/shared/herdr-connection.js:12`. That is upstream and not fixed here.

Bead-Id: harness-plugins-jisj
