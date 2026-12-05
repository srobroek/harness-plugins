import { describe, expect, setDefaultTimeout, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { writeExecutable } from "@srobroek/opencode-lib/executable-fixture"
import {
  type Exec,
  type ExecOptions,
  execBounded,
  findMachine,
  hcExecArgs,
  hcTransport,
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

