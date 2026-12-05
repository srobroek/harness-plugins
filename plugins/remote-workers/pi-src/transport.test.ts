import { describe, expect, setDefaultTimeout, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { writeExecutable } from "@srobroek/opencode-lib/executable-fixture"
import {
  decodeScreen,
  type Exec,
  type ExecOptions,
  execBounded,
  findMachine,
  hcExecArgs,
  hcTransport,
  launchFailure,
  listHerdrMachines,
  listMachines,
  localTransport,
  machineTransport,
  parseExecResult,
  parseHerdrMachines,
  parseMachines,
  REMOTE_PATH,
  remoteScript,
  shQuote,
} from "./transport.ts"

describe("launchFailure", () => {
  const timedOut = (error: string) => ({ code: null, stdout: "", stderr: "", error })
  test("a launch call that timed out on the run's deadline reports the deadline", () => {
    expect(launchFailure(timedOut("timed out after 399 ms"), "timed out after 400 ms")).toBe("timed out after 400 ms")
  })
  test("another launch error after the deadline keeps its own cause", () => {
    expect(launchFailure(timedOut("spawn hc ENOENT"), "timed out after 400 ms")).toBe("spawn hc ENOENT")
  })
  test("before the deadline, the launch call's own timeout is kept", () => {
    expect(launchFailure(timedOut("timed out after 30000 ms"), undefined)).toBe("timed out after 30000 ms")
  })
})

// The stub-hc test starts a few sh processes; a loaded machine is slow to start executables.
setDefaultTimeout(30_000)

const b64 = (text: string) => Buffer.from(text).toString("base64")
const hcRow = (name: string, id: string, state: string, target = name) => ({ host: "h", id, name, state, target, via: false })
const MACHINES = JSON.stringify({
  machines: [hcRow("builder", "m-1", "connected", "user@builder.example"), hcRow("spare", "m-2", "needs-login")],
})
const HERDR = JSON.stringify([{ id: "h-1", label: "builder", target: "user@builder.example", session: "default", enabled: true, selected: false }])

type ExecCall = { file: string; args: readonly string[]; options: ExecOptions }

function fakeExec(answer: (call: ExecCall) => { code: number | null; stdout?: string; stderr?: string }): Exec & {
  calls: ExecCall[]
} {
  const calls: ExecCall[] = []
  const exec = (async (file, args, options) => {
    const call = { file, args, options }
    calls.push(call)
    const result = answer(call)
    return { code: result.code, stdout: result.stdout ?? "", stderr: result.stderr ?? "" }
  }) as Exec & { calls: ExecCall[] }
  exec.calls = calls
  return exec
}

describe("machines", () => {
  test("parses the hc catalog, as { machines } or a bare list", () => {
    expect(parseMachines(MACHINES)).toEqual([
      { id: "m-1", label: "builder", target: "user@builder.example", enabled: true, state: "connected" },
      { id: "m-2", label: "spare", target: "spare", enabled: false, state: "needs-login" },
    ])
    expect(parseMachines(JSON.stringify(JSON.parse(MACHINES).machines))).toHaveLength(2)
    expect(parseMachines('{"machines":[]}')).toEqual([])
    expect(() => parseMachines('[{"id": 1}]')).toThrow("entry 0")
    expect(() => parseMachines('"no"')).toThrow("no machine list")
    expect(() => parseMachines('{"machines":[{"name":"a","id":"b","target":"c"}]}')).toThrow("entry 0")
  })

  test("parses the Herdr saved machines into labels and ids", () => {
    expect(parseHerdrMachines(HERDR)).toEqual(["builder", "h-1"])
    expect(() => parseHerdrMachines('[{"label": 1}]')).toThrow("entry 0")
    expect(() => parseHerdrMachines("{}")).toThrow("no machine list")
  })

  test("finds by id first, then a unique name, and refuses unknown, ambiguous, not connected and local", () => {
    const machines = parseMachines(MACHINES)
    expect(findMachine(machines, "builder")).toMatchObject({ id: "m-1" })
    expect(findMachine(machines, "m-1")).toMatchObject({ label: "builder" })
    expect(findMachine(machines, "user@builder.example")).toContain("not an hc machine")
    expect(findMachine(machines, "spare")).toContain("not connected")
    expect(findMachine(machines, "local")).toContain("this machine")
    expect(findMachine([{ id: "x", label: "-oProxyCommand=y", target: "x", enabled: true }], "x")).toContain("no usable hc name")
    const tricky = [
      { id: "a-1", label: "m-2", target: "a.example", enabled: true },
      { id: "m-2", label: "b", target: "b.example", enabled: true },
      { id: "c-1", label: "twin", target: "c.example", enabled: true },
      { id: "c-2", label: "twin", target: "d.example", enabled: true },
    ]
    expect(findMachine(tricky, "m-2")).toMatchObject({ target: "b.example" })
    expect(findMachine(tricky, "twin")).toContain("ambiguous")
    expect(findMachine(tricky, "c-2")).toMatchObject({ target: "d.example" })
  })
})

describe("hc exec", () => {
  test("the arguments are argv only: the machine after --on, the script as one sh -c word", () => {
    const args = hcExecArgs("builder", "echo $1", ["it's", "$HOME"], 90_000)
    expect(args.slice(0, 7)).toEqual(["exec", "--json", "--on", "builder", "--timeout", "90", "--"])
    expect(args.slice(7, 9)).toEqual(["sh", "-c"])
    expect(args[9]).toBe(remoteScript("echo $1"))
    expect(args[9]).toContain(`PATH="${REMOTE_PATH}"; export PATH`)
    expect(args.slice(10)).toEqual(["remote-workers", "it's", "$HOME"])
  })

  test("the timeout is whole seconds, at least 1 and at most hc's 600", () => {
    expect(hcExecArgs("m", "x", [], 1)[5]).toBe("1")
    expect(hcExecArgs("m", "x", [], 1_500)[5]).toBe("2")
    expect(hcExecArgs("m", "x", [], 30 * 60_000)[5]).toBe("600")
  })

  test("decodes the base64 streams and the exit code", () => {
    const ok = JSON.stringify({ code: 3, ms: 9, signal: null, stderr: b64("bad\n"), stdout: b64("a\tb\n"), timed_out: false, truncated: false })
    expect(parseExecResult(ok)).toEqual({ code: 3, stdout: "a\tb\n", stderr: "bad\n" })
    const timedOut = parseExecResult(JSON.stringify({ code: null, signal: "SIGKILL", stderr: "", stdout: "", timed_out: true, truncated: false }))
    expect(timedOut).toMatchObject({ code: null, error: "timed out on the machine" })
    const cut = parseExecResult(JSON.stringify({ code: 0, stderr: "", stdout: "", timed_out: false, truncated: true }))
    expect(cut.error).toContain("limit")
    const signalled = parseExecResult(JSON.stringify({ code: null, signal: "SIGSEGV", stderr: "", stdout: "", timed_out: false, truncated: false }))
    expect(signalled.error).toContain("SIGSEGV")
    expect(parseExecResult("not json").error).toContain("no JSON")
    expect(parseExecResult("{}").error).toContain("unexpected")
  })

  test("quoting survives a real sh", async () => {
    const tricky = ["it's", "a b", "$HOME", "`x`", ""]
    const command = ["sh", "-c", shQuote('for a in "$@"; do printf "[%s]" "$a"; done'), "remote-workers", ...tricky.map(shQuote)].join(" ")
    const result = await execBounded("sh", ["-c", command], { env: process.env, timeoutMs: 5_000 })
    expect(result.stdout).toBe("[it's][a b][$HOME][`x`][]")
    expect(shQuote("a'b")).toBe("'a'\\''b'")
  })
})

describe("machineTransport", () => {
  test("resolves through hc machine ls, then runs the script through hc exec --on", async () => {
    const exec = fakeExec((call) =>
      call.args[0] === "machine"
        ? { code: 0, stdout: MACHINES }
        : { code: 0, stdout: JSON.stringify({ code: 0, stderr: b64("w\n"), stdout: b64("ran\n"), timed_out: false, truncated: false }) },
    )
    const transport = await machineTransport("builder", { exec, env: { HOME: "/h" } })
    if (typeof transport === "string") throw new Error(transport)
    expect(transport.machine).toBe("builder")
    const result = await transport.run("echo ran", ["a"], { timeoutMs: 1_000 })
    expect(result).toEqual({ code: 0, stdout: "ran\n", stderr: "w\n" })
    expect(exec.calls[0]).toMatchObject({ file: "hc", args: ["machine", "ls", "--json"] })
    expect(exec.calls[1]?.file).toBe("hc")
    expect(exec.calls[1]?.args).toEqual(hcExecArgs("builder", "echo ran", ["a"], 1_000))
    expect(exec.calls[1]?.options.env).toEqual({ HOME: "/h" })
  })

  test("uses HC_BIN and HERDR_BIN when set", async () => {
    const exec = fakeExec(() => ({ code: 0, stdout: MACHINES }))
    await listMachines({ exec, env: { HC_BIN: "/opt/hc" } })
    expect(exec.calls[0]?.file).toBe("/opt/hc")
    const herdr = fakeExec(() => ({ code: 0, stdout: HERDR }))
    expect(await listHerdrMachines({ exec: herdr, env: { HERDR_BIN: "/opt/herdr" } })).toEqual(["builder", "h-1"])
    expect(herdr.calls[0]).toMatchObject({ file: "/opt/herdr", args: ["machine", "list", "--json"] })
  })

  test("a failed or malformed catalog, or an unknown machine, is a reason and runs nothing there", async () => {
    const failed = fakeExec(() => ({ code: 1, stderr: "no server\n" }))
    expect(await machineTransport("builder", { exec: failed, env: {} })).toBe("hc machine ls failed: no server")
    expect(await listHerdrMachines({ exec: failed, env: {} })).toBe("herdr machine list failed: no server")
    const malformed = fakeExec(() => ({ code: 0, stdout: "{" }))
    expect(typeof (await machineTransport("builder", { exec: malformed, env: {} }))).toBe("string")
    const unknown = fakeExec(() => ({ code: 0, stdout: MACHINES }))
    expect(await machineTransport("ghost", { exec: unknown, env: {} })).toContain("not an hc machine")
    expect(unknown.calls).toHaveLength(1)
  })

  test("hc failing itself is a transport error, not a program exit", async () => {
    const machine = { id: "m", label: "builder", target: "builder", enabled: true }
    const failing = fakeExec(() => ({ code: 1, stderr: "hc: machine builder unreachable\n" }))
    const result = await hcTransport(machine, failing, {}).run("true", [], { timeoutMs: 1_000 })
    expect(result).toMatchObject({ code: null, error: "hc exec failed: hc: machine builder unreachable" })
  })
})

describe("a stub hc binary", () => {
  // The stub answers `machine ls --json` and runs the program after `--` locally, as `hc exec --json` reports it.
  const stub = `#!/bin/sh
case "$1" in
  machine) printf '%s' '${MACHINES}'; exit 0 ;;
  exec)
    shift
    while [ "$1" != "--" ]; do shift; done
    shift
    err="$HOME/stderr"
    out=$("$@" 2>"$err"); code=$?
    printf '{"code":%s,"stdout":"%s","stderr":"%s","timed_out":false,"truncated":false}' "$code" "$(printf '%s\\n' "$out" | base64 | tr -d '\\n')" "$(base64 < "$err" | tr -d '\\n')"
    ;;
esac
`
  test("lists machines and runs a script with its arguments and exit code", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rw-hc-"))
    try {
      writeExecutable(join(dir, "hc"), stub)
      const env = { PATH: process.env.PATH ?? "", HOME: dir, HC_BIN: join(dir, "hc") }
      expect(await listMachines({ env })).toMatchObject([
        { label: "builder", enabled: true },
        { label: "spare", enabled: false },
      ])
      const transport = await machineTransport("builder", { env })
      if (typeof transport === "string") throw new Error(transport)
      const result = await transport.run('printf "%s|%s" "$1" "$2"; echo oops >&2; exit 4', ["a b", "it's"], { timeoutMs: 10_000 })
      expect(result.code).toBe(4)
      expect(result.stdout.trim()).toBe("a b|it's")
      expect(result.stderr).toBe("oops\n")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("a long step through a stub hc run", () => {
  // The stub runs the program after `--` in the background and keeps its screen like a pty does: stdout and
  // stderr merged, tabs turned into spaces. It logs every call to $HOME/calls.
  const stub = `#!/bin/sh
echo "$*" >> "$HOME/calls"
last() { for a; do :; done; printf '%s' "\${a#*/}"; }
raw() { for a; do :; done; printf '%s' "$a"; }
case "$1" in
  run)
    shift
    n=
    while [ "$1" != "--" ]; do [ "$1" = "--name" ] && n=$2; shift; done
    shift
    d="$HOME/term-$n"; mkdir -p "$d"
    ( "$@" > "$d/raw" 2>&1 < /dev/null; echo $? > "$d/code" ) >/dev/null 2>&1 &
    echo $! > "$d/pid"
    [ -f "$HOME/runsleep" ] && sleep "$(cat "$HOME/runsleep")"
    if [ -f "$HOME/noaddr" ]; then printf '{}'; else printf '{"address":"builder/%s","state":"live"}' "$n"; fi ;;
  get)
    d="$HOME/term-$(last "$@")"
    case "$(raw "$@")" in */*) ;; *) [ -f "$HOME/getfail" ] && { printf '{"error":"unreachable"}'; exit 1; }; printf '{"address":"builder/%s","state":"live"}' "$(last "$@")"; exit 0 ;; esac
    [ -f "$HOME/getsleep" ] && sleep "$(cat "$HOME/getsleep")"
    if [ -f "$HOME/getsleeponce" ] && [ ! -f "$HOME/getslept" ]; then touch "$HOME/getslept"; sleep "$(cat "$HOME/getsleeponce")"; fi
    if [ -f "$d/killed" ]; then printf '{"state":"finished","exit_code":null,"reason":"killed"}'
    elif [ -f "$d/code" ]; then printf '{"state":"finished","exit_code":%s,"reason":"exited"}' "$(cat "$d/code")"
    else printf '{"state":"live","exit_code":null}'; fi ;;
  read)
    d="$HOME/term-$(last "$@")"
    [ -f "$HOME/screen.json" ] && { cat "$HOME/screen.json"; exit 0; }
    printf '{"complete":true,"how":"screen","text":"%s"}' "$(tr '\\t' ' ' < "$d/raw" | sed 's/$/\\\\n/' | tr -d '\\n')" ;;
  kill) [ -f "$HOME/killfail" ] && { printf '{"error":"nope"}'; exit 1; }
    d="$HOME/term-$(last "$@")"; touch "$d/killed"; kill "$(cat "$d/pid")" 2>/dev/null
    if [ -f "$HOME/killempty" ]; then printf '{}'; else printf '{"address":"builder/%s","state":"finished","reason":"killed"}' "$(last "$@")"; fi ;;
  rm) if [ -f "$HOME/rmfail" ]; then printf '{"error":"busy"}'; exit 1; fi
    if [ -f "$HOME/rmempty" ]; then printf '{}'; exit 0; fi
    if [ -f "$HOME/rmother" ]; then printf '{"removed":"other"}'; exit 0; fi
    printf '{"removed":"builder/%s"}' "$(last "$@")" ;;
  ls) if [ -f "$HOME/lsfile" ]; then n=$(ls -d "$HOME"/term-* | head -1); sed "s/NAME/\${n##*/term-}/g" "$HOME/lsfile"; else printf '{"terminals":[]}'; fi ;;
esac
`
  async function withStub<T>(
    body: (transport: ReturnType<typeof hcTransport>, dir: string) => Promise<T>,
    flags: Record<string, string> = {},
  ): Promise<T> {
    const dir = mkdtempSync(join(tmpdir(), "rw-hcrun-"))
    try {
      writeExecutable(join(dir, "hc"), stub)
      for (const [flag, content] of Object.entries(flags)) writeFileSync(join(dir, flag), content)
      const env = { PATH: process.env.PATH ?? "", HOME: dir, HC_BIN: join(dir, "hc") }
      const machine = { id: "m", label: "builder", target: "builder", enabled: true }
      return await body(hcTransport(machine, execBounded, env, 20), dir)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
  const calls = (dir: string) => readFileSync(join(dir, "calls"), "utf8").split("\n").filter(Boolean)

  test("success: the exit code, tabs and both streams survive, and the terminal is removed", async () => {
    await withStub(async (transport, dir) => {
      const result = await transport.run('printf "ok\\t%s\\n" "$1"; echo oops >&2', ["a b"], { timeoutMs: 10_000, long: true })
      expect(result).toEqual({ code: 0, stdout: "ok\ta b\n", stderr: "oops\n" })
      const log = calls(dir)
      expect(readFileSync(join(dir, "calls"), "utf8")).toMatch(/^run --on builder --bg --json --name rw-[a-z0-9-]+ -- sh -c [\s\S]* remote-workers a b\n/)
      expect(log.some((line) => line.startsWith("exec"))).toBe(false)
      expect(log.at(-1)).toMatch(/^rm --json builder\/rw-/)
      expect(log.some((line) => line.startsWith("kill"))).toBe(false)
    })
  })

  test("a non-zero exit is the program's code", async () => {
    await withStub(async (transport) => {
      const result = await transport.run("echo partial; exit 7", [], { timeoutMs: 10_000, long: true })
      expect(result).toEqual({ code: 7, stdout: "partial\n", stderr: "" })
    })
  })

  test("the deadline kills the terminal and reports a timeout", async () => {
    await withStub(async (transport, dir) => {
      const result = await transport.run("sleep 5", [], { timeoutMs: 300, long: true })
      expect(result.code).toBeNull()
      expect(result.error).toMatch(/^timed out after 300 ms; the terminal builder\/rw-\S+ was killed and removed$/)
      const log = calls(dir)
      expect(log.findIndex((line) => line.startsWith("kill"))).toBeGreaterThan(0)
      expect(log.at(-1)).toMatch(/^rm /)
    })
  })

  const e = (text: string) => Buffer.from(text).toString("base64")
  const screenJson = (text: string, complete = true) => JSON.stringify({ complete, how: "screen", text })
  const malformed: [string, string, boolean, RegExp][] = [
    ["a missing RW-END", `RW-OUT\n${e("data")}\nRW-ERR\n`, true, /expected one/],
    ["a duplicated RW-ERR", `RW-OUT\n${e("data")}\nRW-ERR\nRW-ERR\nRW-END\n`, true, /expected one/],
    ["an RW-END prefix instead of the line", `RW-OUT\n${e("data")}\nRW-ERR\nRW-END-contamination\n`, true, /expected one/],
    ["text after RW-END", `RW-OUT\n${e("data")}\nRW-ERR\nRW-END\nRW-END-x\n`, true, /after the RW-END/],
    ["markers out of order", `RW-ERR\nRW-OUT\nRW-END\n`, true, /out of order/],
    ["invalid base64", `RW-OUT\n!!!!\nRW-ERR\nRW-END\n`, true, /not valid base64/],
    ["unpadded base64", `RW-OUT\nYQ\nRW-ERR\nRW-END\n`, true, /not valid base64/],
    ["a stray line inside a section", `RW-OUT\n${e("data")}\nnoise\nRW-ERR\nRW-END\n`, true, /not valid base64/],
    ["an incomplete read", `RW-OUT\n${e("data")}\nRW-ERR\nRW-END\n`, false, /whole screen/],
  ]
  for (const [label, text, complete, pattern] of malformed) {
    test(`${label} is a transport error with no stdout`, async () => {
      await withStub(
        async (transport) => {
          const result = await transport.run("echo hi", [], { timeoutMs: 10_000, long: true })
          expect(result.code).toBeNull()
          expect(result.stdout).toBe("")
          expect(result.error).toMatch(pattern)
        },
        { "screen.json": screenJson(text, complete) },
      )
    })
  }

  test("a lost launch reply is recovered by name: killed, confirmed and removed", async () => {
    await withStub(
      async (transport, dir) => {
        const result = await transport.run("sleep 2", [], { timeoutMs: 10_000, long: true })
        expect(result.code).toBeNull()
        expect(result.error).toMatch(/^hc run returned no terminal address; the terminal builder\/rw-\S+ was killed and removed$/)
        const log = calls(dir)
        expect(log.some((line) => /^get --json rw-[a-z0-9-]+$/.test(line))).toBe(true)
        expect(log.some((line) => line.startsWith("kill --json builder/rw-"))).toBe(true)
        expect(log.at(-1)).toMatch(/^rm --json builder\/rw-/)
      },
      { noaddr: "1" },
    )
  })

  test("a launch that outlives the deadline is bounded, and its terminal is cleaned up", async () => {
    const started = Date.now()
    await withStub(
      async (transport, dir) => {
        const result = await transport.run("sleep 2", [], { timeoutMs: 400, long: true })
        expect(Date.now() - started).toBeLessThan(4_000)
        expect(result.code).toBeNull()
        expect(result.error).toMatch(/^timed out after 400 ms; the terminal builder\/rw-\S+ was killed and removed$/)
        expect(calls(dir).some((line) => line.startsWith("kill "))).toBe(true)
      },
      { runsleep: "1.5" },
    )
  })

  test("a kill that is not confirmed is reported, and the terminal is not removed", async () => {
    await withStub(
      async (transport, dir) => {
        const result = await transport.run("sleep 5", [], { timeoutMs: 300, long: true })
        expect(result.code).toBeNull()
        expect(result.error).toMatch(/timed out after 300 ms; the terminal builder\/rw-\S+ could not be confirmed killed/)
        expect(result.error).toContain("kill failed")
        expect(result.error).toContain("not removed")
        expect(result.error).not.toMatch(/was killed/)
        expect(calls(dir).some((line) => line.startsWith("rm --json"))).toBe(false)
      },
      { killfail: "1" },
    )
  })

  test("a failed rm is reported, never claimed", async () => {
    await withStub(
      async (transport) => {
        const result = await transport.run("sleep 2", [], { timeoutMs: 300, long: true })
        expect(result.error).toMatch(/was killed but could not be confirmed removed \(rm failed/)
      },
      { rmfail: "1" },
    )
    await withStub(
      async (transport) => {
        const result = await transport.run("echo ok", [], { timeoutMs: 10_000, long: true })
        expect(result.code).toBe(0)
        expect(result.stdout).toBe("ok\n")
        expect(result.stderr).toBe("")
        expect(result.cleanupWarning).toMatch(/^the terminal builder\/rw-\S+ had exited on its own but could not be confirmed removed \(rm failed/)
      },
      { rmfail: "1" },
    )
  })

  test("an rm reply that does not name the terminal is not a removal", async () => {
    for (const flag of ["rmempty", "rmother"]) {
      await withStub(
        async (transport) => {
          const result = await transport.run("echo ok", [], { timeoutMs: 10_000, long: true })
          expect(result).toMatchObject({ code: 0, stdout: "ok\n" })
          expect(result.cleanupWarning).toContain("could not be confirmed removed (rm failed: hc did not acknowledge the removal)")
        },
        { [flag]: "1" },
      )
    }
  })

  test("a kill reply that does not name the terminal is not a confirmed kill", async () => {
    await withStub(
      async (transport) => {
        const result = await transport.run("sleep 5", [], { timeoutMs: 300, long: true })
        expect(result.error).toContain("kill failed: hc did not acknowledge it")
        expect(result.error).toMatch(/was confirmed stopped/)
        expect(result.error).not.toMatch(/was killed|had exited on its own/)
      },
      { killempty: "1" },
    )
  })

  test("a successful removal leaves no warning", async () => {
    await withStub(async (transport) => {
      const result = await transport.run("echo ok", [], { timeoutMs: 10_000, long: true })
      expect(result.cleanupWarning).toBeUndefined()
    })
  })

  const ls = (machineState: string, terminals: unknown[], machinesFirst = true) =>
    JSON.stringify(
      machinesFirst
        ? { machines: [{ name: "builder", state: machineState }], terminals }
        : { terminals, machines: [{ name: "builder", state: machineState }] },
    )

  test("an orphan is found in the terminals of hc ls --all, whatever the key order", async () => {
    for (const machinesFirst of [true, false]) {
      await withStub(
        async (transport, dir) => {
          const result = await transport.run("sleep 2", [], { timeoutMs: 10_000, long: true })
          expect(result.error).toMatch(/^hc run returned no terminal address; the terminal builder\/rw-\S+ was killed and removed$/)
          expect(calls(dir).some((line) => line === "ls --all --json")).toBe(true)
        },
        { noaddr: "1", getfail: "1", lsfile: ls("connected", [{ address: "builder/NAME", name: "NAME" }], machinesFirst) },
      )
    }
  })

  test("an unreachable machine's listing is uncertainty, not absence", async () => {
    await withStub(
      async (transport) => {
        const result = await transport.run("sleep 2", [], { timeoutMs: 10_000, long: true })
        expect(result.error).toMatch(/could not be checked/)
        expect(result.error).not.toMatch(/was killed/)
      },
      { noaddr: "1", getfail: "1", lsfile: ls("disconnected", []) },
    )
    await withStub(
      async (transport) => {
        const result = await transport.run("sleep 2", [], { timeoutMs: 10_000, long: true })
        expect(result.error).toMatch(/could not be checked/)
      },
      { noaddr: "1", getfail: "1", lsfile: JSON.stringify({ machines: [], other: [] }) },
    )
  })

  test("a poll is bounded by the deadline", async () => {
    const started = Date.now()
    await withStub(
      async (transport) => {
        const result = await transport.run("sleep 3", [], { timeoutMs: 500, long: true })
        // Only the first `get` (the poll) hangs, for 20 s; cleanup's own gets answer at once. A poll bound
        // by the 500 ms deadline ends well under 10 s; one bound only by the 30 s per-call timeout takes 20 s.
        expect(Date.now() - started).toBeLessThan(10_000)
        expect(result.error).toMatch(/^timed out after 500 ms/)
      },
      { getsleeponce: "20" },
    )
  })

  test("a finished result that arrives after the deadline is a timeout", async () => {
    await withStub(
      async (transport) => {
        const result = await transport.run("echo ok", [], { timeoutMs: 400, long: true })
        expect(result.code).toBeNull()
        expect(result.stdout).toBe("")
        expect(result.error).toMatch(/^timed out after 400 ms/)
      },
      { getsleep: "0.6" },
    )
  })

  test("a cancellation during a poll beats a finished result", async () => {
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 150)
    await withStub(
      async (transport) => {
        const result = await transport.run("echo ok", [], { timeoutMs: 10_000, long: true, signal: controller.signal })
        expect(result.code).toBeNull()
        expect(result.error).toMatch(/^aborted/)
      },
      { getsleep: "0.5" },
    )
  })

  test("a short step still uses hc exec", async () => {
    await withStub(async (transport, dir) => {
      await transport.run("true", [], { timeoutMs: 1_000 })
      expect(calls(dir)[0]).toMatch(/^exec /)
    })
  })

  test("decodeScreen keeps an embedded CR and allows only empty padding after RW-END", () => {
    const enc = (text: string) => Buffer.from(text).toString("base64")
    expect(decodeScreen(`RW-OUT\n${enc("a")}\nRW-ERR\nRW-END\n\n`)).toEqual({ stdout: "a", stderr: "" })
    expect(decodeScreen(`RW-OUT\n${enc("a")}\nRW-ERR\nRW-END\n   \n`).error).toMatch(/after the RW-END/)
    expect(decodeScreen(`RW-OUT\n${enc("a")}\r\nRW-ERR\nRW-END`).error).toBeDefined()
    expect(decodeScreen(`RW-OUT\n${enc("a")}\nRW-ERR\nRW-END\r`).error).toMatch(/expected one/)
  })

  test("only CRLF line endings of the screen are normalized", async () => {
    const e = (text: string) => Buffer.from(text).toString("base64")
    await withStub(
      async (transport) => {
        const ok = await transport.run("echo hi", [], { timeoutMs: 10_000, long: true })
        expect(ok).toMatchObject({ code: 0, stdout: "a" })
      },
      { "screen.json": screenJson(`RW-OUT\r\n${e("a")}\r\nRW-ERR\r\nRW-END\r\n`) },
    )
    await withStub(
      async (transport) => {
        const bad = await transport.run("echo hi", [], { timeoutMs: 10_000, long: true })
        expect(bad.code).toBeNull()
        expect(bad.error).toMatch(/unreadable output/)
      },
      { "screen.json": screenJson(`RW-OUT\n${e("a")}\rX\nRW-ERR\nRW-END\n`) },
    )
  })

  test("decodeScreen reads the markers, and a screen without them is the stderr", () => {
    const enc = (text: string) => Buffer.from(text).toString("base64")
    expect(decodeScreen(`RW-OUT\n${enc("a\tb\n")}\nRW-ERR\nRW-END`)).toEqual({ stdout: "a\tb\n", stderr: "" })
    expect(decodeScreen("boom")).toMatchObject({ stdout: "", stderr: "boom", error: expect.any(String) })
  })
})

describe("execBounded and localTransport", () => {
  test("a local script gets its arguments and runs in the given directory", async () => {
    const transport = localTransport(execBounded, process.env, "/")
    const result = await transport.run('printf "%s|%s" "$PWD" "$1"', ["arg"], { timeoutMs: 5_000 })
    expect(result).toEqual({ code: 0, stdout: "/|arg", stderr: "" })
  })

  test("a timeout ends the process and reports it", async () => {
    const result = await execBounded("sh", ["-c", "sleep 5"], { env: process.env, timeoutMs: 50 })
    expect(result.code).toBeNull()
    expect(result.error).toBe("timed out after 50 ms")
  })

  test("an abort ends the process", async () => {
    const controller = new AbortController()
    const running = execBounded("sh", ["-c", "sleep 5"], { env: process.env, timeoutMs: 5_000, signal: controller.signal })
    controller.abort()
    expect((await running).error).toBe("aborted")
  })

  test("output over the limit ends the process", async () => {
    const result = await execBounded("sh", ["-c", "yes"], { env: process.env, timeoutMs: 5_000, maxBytes: 1024 })
    expect(result.error).toBe("stdout exceeded the output limit")
  })

  test("a stop also ends the processes the child started", async () => {
    // A grandchild that outlived its shell kept writing into the test process and slowed the whole suite.
    const result = await execBounded("sh", ["-c", "sleep 30 & echo $!; wait"], { env: process.env, timeoutMs: 200 })
    expect(result.error).toBe("timed out after 200 ms")
    const pid = Number(result.stdout.trim())
    expect(pid).toBeGreaterThan(0)
    await Bun.sleep(50)
    expect(() => process.kill(pid, 0)).toThrow()
  })

  test("a missing program is an error, not a throw", async () => {
    const result = await execBounded("remote-workers-no-such-program", [], { env: process.env, timeoutMs: 1_000 })
    expect(result.code).toBeNull()
    expect(result.error).toBeDefined()
  })
})

