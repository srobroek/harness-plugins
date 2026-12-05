import { describe, expect, test } from "bun:test"
import type { SupervisedRun } from "@srobroek/opencode-lib/subprocess"
import {
  chooseScanRunner,
  confirmScan,
  countFindings,
  DEFAULT_TIMEOUT_SECONDS,
  interpretScan,
  MAX_OUTPUT_CHARS,
  NPX_RUNNER,
  readScanParams,
  resolveTargets,
  runScan,
  SCAN_DESCRIPTION,
  SCAN_TOOL,
  scanArgv,
} from "./impeccable.ts"

const exited = (exitCode: number, stdout: string, stderr = ""): SupervisedRun => ({
  kind: "exited",
  exitCode,
  signalCode: null,
  stdout,
  stderr,
})

describe("readScanParams", () => {
  test("defaults the timeout and config use", () => {
    expect(readScanParams({ targets: ["src"] })).toEqual({
      targets: ["src"],
      noConfig: false,
      timeoutSeconds: DEFAULT_TIMEOUT_SECONDS,
    })
  })

  test("rejects missing targets, flag-shaped targets and a bad timeout", () => {
    expect(readScanParams({})).toBeString()
    expect(readScanParams({ targets: [] })).toBeString()
    expect(readScanParams({ targets: [""] })).toBeString()
    expect(readScanParams({ targets: ["--list-rules"] })).toContain("./--list-rules")
    expect(readScanParams({ targets: ["src"], timeoutSeconds: 0 })).toBeString()
    expect(readScanParams({ targets: ["src"], timeoutSeconds: 1.5 })).toBeString()
    expect(readScanParams({ targets: ["src"], noConfig: "yes" })).toBeString()
    expect(readScanParams({ targets: ["src"], viewport: "375" })).toBeString()
    expect(readScanParams({ targets: ["http://localhost:3000"], viewport: "375x812" })).toMatchObject({
      viewport: "375x812",
    })
  })

  test("a URL is the only target, and a viewport needs one", () => {
    expect(readScanParams({ targets: ["http://a.test", "http://b.test"] })).toContain("exactly one target")
    expect(readScanParams({ targets: ["http://a.test", "src"] })).toContain("exactly one target")
    expect(readScanParams({ targets: ["src"], viewport: "375x812" })).toContain("URL scans only")
    expect(readScanParams({ targets: ["src", "docs"] })).toMatchObject({ targets: ["src", "docs"] })
    expect(readScanParams({ targets: ["HTTPS://e.test"] })).toMatchObject({ targets: ["HTTPS://e.test"] })
  })
})

test("paths resolve against the session directory; URLs and absolute paths stay", () => {
  expect(resolveTargets(["src", "/abs/x.html", "http://localhost:3000/a", "HTTPS://e.test"], "/p")).toEqual([
    "/p/src",
    "/abs/x.html",
    "http://localhost:3000/a",
    "HTTPS://e.test",
  ])
})

test("scanArgv runs detect with JSON output and the raw-scan switch only when asked", () => {
  expect(scanArgv({ targets: ["a"], noConfig: false, timeoutSeconds: 1 }, ["/p/a"])).toEqual([
    "npx",
    "--yes",
    "impeccable",
    "detect",
    "--json",
    "/p/a",
  ])
  expect(scanArgv({ targets: ["a"], noConfig: true, timeoutSeconds: 1 }, ["/p/a"])).toContain("--no-config")
  expect(scanArgv({ targets: ["u"], noConfig: false, viewport: "375x812", timeoutSeconds: 1 }, ["http://x"]).slice(5)).toEqual([
    "--viewport",
    "375x812",
    "http://x",
  ])
})

test("countFindings reads an array or a findings list, else gives up", () => {
  expect(countFindings([{}, {}])).toBe(2)
  expect(countFindings({ findings: [{}] })).toBe(1)
  expect(countFindings({ results: [] })).toBe(0)
  expect(countFindings({ other: 1 })).toBeNull()
  expect(countFindings("x")).toBeNull()
})

describe("interpretScan", () => {
  test("exit 0 is clean, exit 2 is findings, both ok", () => {
    expect(interpretScan(exited(0, "[]"), 1)).toMatchObject({ ok: true, status: "clean", findings: 0 })
    const found = interpretScan(exited(2, '[{"antipattern":"side-tab","line":0}]', "human text"), 1)
    expect(found).toMatchObject({ ok: true, status: "findings", findings: 1, exitCode: 2 })
    expect(found.text).toContain('"side-tab"')
    expect(found.text).not.toContain("human text")
  })

  test("exit 1 is an unscanned target and anything else a failure that keeps stderr", () => {
    expect(interpretScan(exited(1, "[]"), 1)).toMatchObject({ ok: false, status: "unscanned" })
    const failed = interpretScan(exited(127, "", "npx: not found"), 1)
    expect(failed).toMatchObject({ ok: false, status: "failed", findings: null })
    expect(failed.text).toContain("npx: not found")
  })

  test("a run with no exit is no verdict", () => {
    const timeout = interpretScan({ kind: "timeout", stdout: "", stderr: "" }, 7)
    expect(timeout).toMatchObject({ ok: false, status: "timeout" })
    expect(timeout.text).toContain("7s")
    expect(interpretScan({ kind: "aborted", stdout: "", stderr: "" }, 1).status).toBe("aborted")
    expect(interpretScan({ kind: "lost", stdout: "", stderr: "" }, 1).status).toBe("lost")
  })

  test("an unscanned or failed run keeps its stderr reason beside JSON on stdout", () => {
    const unscanned = interpretScan(exited(1, '[{"antipattern":"x","line":1}]', "ENOENT: no such file ./missing.html"), 1)
    expect(unscanned).toMatchObject({ ok: false, status: "unscanned", findings: 1 })
    expect(unscanned.text).toContain('"antipattern"')
    expect(unscanned.text).toContain("ENOENT: no such file ./missing.html")
    const failed = interpretScan(exited(3, "[]", "engine crashed"), 1)
    expect(failed.text).toContain("engine crashed")
  })

  test("a long stderr is cut to the output cap on every failure path", () => {
    const noise = "e".repeat(2 * MAX_OUTPUT_CHARS)
    const timeout = interpretScan({ kind: "timeout", stdout: "", stderr: noise }, 7)
    expect(timeout.text.length).toBeLessThan(MAX_OUTPUT_CHARS + 500)
    expect(timeout.text).toContain("7s")
    expect(timeout.text).toContain("cut at")
    const beside = interpretScan(exited(1, JSON.stringify(["x".repeat(MAX_OUTPUT_CHARS)]), noise), 1)
    expect(beside.text.length).toBeLessThan(MAX_OUTPUT_CHARS + 500)
    expect(beside.text).toContain("eeee")
    const bare = interpretScan(exited(127, "", noise), 1)
    expect(bare.text.length).toBeLessThan(MAX_OUTPUT_CHARS + 500)
  })

  test("large output is cut", () => {
    const big = JSON.stringify(Array.from({ length: 5000 }, (_, i) => ({ id: i, text: "x".repeat(20) })))
    const result = interpretScan(exited(2, big), 1)
    expect(result.text.length).toBeLessThan(MAX_OUTPUT_CHARS + 200)
    expect(result.text).toContain("output cut")
    expect(result.findings).toBe(5000)
  })
})

test("runScan passes the resolved argv, cwd and timeout to the runner", async () => {
  const calls: unknown[] = []
  const result = await runScan({ targets: ["web"], noConfig: false, timeoutSeconds: 5 }, "/p", undefined, async (argv, options) => {
    calls.push({ argv, options })
    return exited(0, "[]")
  })
  expect(result.status).toBe("clean")
  expect(calls).toEqual([
    {
      argv: ["npx", "--yes", "impeccable", "detect", "--json", "/p/web"],
      options: { cwd: "/p", timeoutMs: 5000, signal: undefined },
    },
  ])
})

test("confirmScan turns only an allowed scan into a prompt", () => {
  const scan = { action: SCAN_TOOL, resources: ["/p/src"], effect: "allow" } as {
    action: string
    resources: string[]
    effect: string
    message?: string
  }
  confirmScan(scan)
  expect(scan.effect).toBe("ask")
  expect(scan.message).toContain("/p/src")
  const denied = { action: SCAN_TOOL, resources: [], effect: "deny" }
  confirmScan(denied)
  expect(denied.effect).toBe("deny")
  const other = { action: "shell", resources: [], effect: "allow" }
  confirmScan(other)
  expect(other.effect).toBe("allow")
})

test("chooseScanRunner prefers the impeccable on PATH and falls back to npx", () => {
  expect(chooseScanRunner((bin) => (bin === "impeccable" ? "/bin/impeccable" : null))).toEqual({
    kind: "path",
    argv: ["/bin/impeccable"],
  })
  expect(chooseScanRunner(() => null)).toEqual(NPX_RUNNER)
})

test("scanArgv and runScan start the detector through the chosen runner", async () => {
  const runner = { kind: "path" as const, argv: ["/bin/impeccable"] }
  expect(scanArgv({ targets: ["a"], noConfig: false, timeoutSeconds: 1 }, ["/p/a"], runner)).toEqual([
    "/bin/impeccable",
    "detect",
    "--json",
    "/p/a",
  ])
  const seen: string[][] = []
  await runScan({ targets: ["a"], noConfig: false, timeoutSeconds: 1 }, "/p", undefined, async (argv) => {
    seen.push(argv)
    return exited(0, "[]")
  }, runner)
  expect(seen[0]?.[0]).toBe("/bin/impeccable")
})

test("the OpenCode description keeps its summary line and says it never downloads", () => {
  expect(SCAN_DESCRIPTION.split("\n")[0]).toBe(
    "Run impeccable's deterministic design detector over files, directories or a URL; returns JSON findings.",
  )
  expect(SCAN_DESCRIPTION).toContain("impeccable on PATH")
  expect(SCAN_DESCRIPTION).toContain("it never downloads")
})
