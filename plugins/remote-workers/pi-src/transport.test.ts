import { describe, expect, test } from "bun:test"
import {
  type Exec,
  type ExecOptions,
  execBounded,
  findMachine,
  identityAgentArgs,
  localTransport,
  machineTransport,
  parseMachines,
  REMOTE_PATH,
  remoteCommand,
  SSH_OPTIONS,
  shellScriptCommand,
  shQuote,
  sshArgs,
  sshEnv,
} from "./transport.ts"

const MACHINES = JSON.stringify([
  { id: "m-1", label: "builder", target: "user@builder.example", session: "default", enabled: true, selected: false },
  { id: "m-2", label: "spare", target: "spare.example", session: "default", enabled: false, selected: false },
])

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
  test("parses the Herdr catalog, in list or object form", () => {
    expect(parseMachines(MACHINES)).toEqual([
      { id: "m-1", label: "builder", target: "user@builder.example", enabled: true },
      { id: "m-2", label: "spare", target: "spare.example", enabled: false },
    ])
    expect(parseMachines(JSON.stringify({ machines: JSON.parse(MACHINES) }))).toHaveLength(2)
    expect(() => parseMachines('[{"id": 1}]')).toThrow("entry 0")
    expect(() => parseMachines('"no"')).toThrow("no machine list")
  })

  test("finds by id first, then a unique label, and refuses unknown, ambiguous, disabled and local", () => {
    const machines = parseMachines(MACHINES)
    expect(findMachine(machines, "builder")).toMatchObject({ id: "m-1" })
    expect(findMachine(machines, "m-1")).toMatchObject({ label: "builder" })
    expect(findMachine(machines, "user@builder.example")).toContain("not a Herdr saved machine")
    expect(findMachine(machines, "spare")).toContain("disabled")
    expect(findMachine(machines, "local")).toContain("this machine")
    expect(findMachine([{ id: "x", label: "x", target: "-oProxyCommand=y", enabled: true }], "x")).toContain("no usable ssh target")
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

describe("commands", () => {
  test("quoting survives a real sh", async () => {
    const tricky = ["it's", "a b", "$HOME", "`x`", ""]
    const command = shellScriptCommand('for a in "$@"; do printf "[%s]" "$a"; done', tricky)
    const result = await execBounded("sh", ["-c", command], { env: process.env, timeoutMs: 5_000 })
    expect(result.stdout).toBe("[it's][a b][$HOME][`x`][]")
    expect(shQuote("a'b")).toBe("'a'\\''b'")
  })

  test("the remote command sets the fixed PATH before the script", () => {
    const command = remoteCommand("echo hi", ["x"])
    expect(command).toStartWith("sh -c ")
    expect(command).toContain(`PATH="${REMOTE_PATH}"; export PATH`)
    expect(command).toEndWith(" remote-workers 'x'")
  })

  test("ssh runs hardened, with the target after --, and sends no local environment", () => {
    const args = sshArgs("user@builder.example", "cmd", { SSH_AUTH_SOCK: "/tmp/agent.sock" })
    expect(args.slice(0, SSH_OPTIONS.length)).toEqual([...SSH_OPTIONS])
    expect(args).toContain("BatchMode=yes")
    expect(args).toContain("StrictHostKeyChecking=yes")
    expect(args).toContain("ForwardAgent=no")
    expect(args).toContain("IdentityAgent=SSH_AUTH_SOCK")
    expect(args.slice(-3)).toEqual(["--", "user@builder.example", "cmd"])
    expect(sshEnv({ HOME: "/h", SECRET_TOKEN: "s", PATH: "/evil" })).toEqual({ PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: "/h" })
  })
})

describe("machineTransport", () => {
  test("resolves through herdr machine list, then runs the script over ssh", async () => {
    const exec = fakeExec((call) => (call.file === "herdr" ? { code: 0, stdout: MACHINES } : { code: 0, stdout: "ran\n" }))
    const transport = await machineTransport("builder", { exec, env: { HOME: "/h" } })
    if (typeof transport === "string") throw new Error(transport)
    expect(transport.machine).toBe("builder")
    const result = await transport.run("echo ran", ["a"], { timeoutMs: 1_000 })
    expect(result.stdout).toBe("ran\n")
    expect(exec.calls[0]?.args).toEqual(["machine", "list", "--json"])
    const ssh = exec.calls[1]
    expect(ssh?.file).toBe("ssh")
    expect(ssh?.args.at(-2)).toBe("user@builder.example")
    expect(ssh?.args.at(-1)).toBe(remoteCommand("echo ran", ["a"]))
    expect(ssh?.options.env).toEqual({ PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: "/h" })
  })

  test("uses HERDR_BIN when set", async () => {
    const exec = fakeExec(() => ({ code: 0, stdout: MACHINES }))
    await machineTransport("builder", { exec, env: { HERDR_BIN: "/opt/herdr" } })
    expect(exec.calls[0]?.file).toBe("/opt/herdr")
  })

  test("a failed or malformed catalog, or an unknown machine, is a reason and runs no ssh", async () => {
    const failed = fakeExec(() => ({ code: 1, stderr: "no server\n" }))
    expect(await machineTransport("builder", { exec: failed, env: {} })).toBe("herdr machine list failed: no server")
    const malformed = fakeExec(() => ({ code: 0, stdout: "{" }))
    expect(typeof (await machineTransport("builder", { exec: malformed, env: {} }))).toBe("string")
    const unknown = fakeExec(() => ({ code: 0, stdout: MACHINES }))
    expect(await machineTransport("ghost", { exec: unknown, env: {} })).toContain("not a Herdr saved machine")
    expect(unknown.calls).toHaveLength(1)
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

describe("identityAgentArgs", () => {
  const sock = '/tmp/a b/%h$X"q\\z.sock'
  test("passes a fixed option and keeps the literal path in the environment", () => {
    expect(identityAgentArgs(sock)).toEqual(["-o", "IdentityAgent=SSH_AUTH_SOCK"])
    expect(sshEnv({ SSH_AUTH_SOCK: sock }).SSH_AUTH_SOCK).toBe(sock)
    expect(sshArgs("t", "c", { SSH_AUTH_SOCK: sock }).join(" ")).not.toContain("a b")
    expect(identityAgentArgs(undefined)).toEqual([])
    expect(identityAgentArgs("")).toEqual([])
  })
  test.skipIf(!Bun.which("ssh"))("ssh reads the socket name from the environment", () => {
    const r = Bun.spawnSync(["ssh", "-F", "/dev/null", "-G", ...identityAgentArgs(sock), "localhost"], { env: { PATH: process.env.PATH ?? "", SSH_AUTH_SOCK: sock } })
    expect(r.exitCode).toBe(0)
    expect(r.stdout.toString().split("\n")).toContain("identityagent SSH_AUTH_SOCK")
  })
})
