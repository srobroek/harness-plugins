import { describe, expect, test } from "bun:test"
import { isCanonicalStart, linuxStart, processStartedAt, psStart, startDiffers, statStartTicks } from "./process-start.ts"

// A real `/proc/<pid>/stat` line, whose command name holds a space and a closing parenthesis.
const STAT = "4242 (my (odd) cmd) S 1 4242 4242 0 -1 4194560 100 0 0 0 1 2 0 0 20 0 1 0 987654 1000 10 18446744073709551615"
const BOOT = "8A1E1C3E-0000-4000-8000-000000000001\n"

describe("canonical process start identities", () => {
  test("Linux: field 22 of /proc/<pid>/stat with the boot id", () => {
    expect(statStartTicks(STAT)).toBe("987654")
    expect(linuxStart(BOOT, STAT)).toBe("linux:8a1e1c3e-0000-4000-8000-000000000001:987654")
    expect(statStartTicks("4242 (cmd S 1")).toBeUndefined()
    expect(statStartTicks("4242 (cmd) S 1 2")).toBeUndefined()
    expect(linuxStart("", STAT)).toBeUndefined()
  })

  test("macOS: C-locale UTC lstart text as epoch seconds", () => {
    expect(psStart("Mon Dec  1 10:00:00 2026\n")).toBe(`ps:${Date.UTC(2026, 11, 1, 10, 0, 0) / 1_000}`)
    expect(psStart("Tue Dec 22 09:05:07 2026")).toBe(`ps:${Date.UTC(2026, 11, 22, 9, 5, 7) / 1_000}`)
    expect(psStart("lun.  1 déc. 10:00:00 2026")).toBeUndefined()
    expect(psStart("")).toBeUndefined()
  })

  test("only two canonical stamps that differ prove a reused pid", () => {
    const a = "ps:1796378400"
    expect(isCanonicalStart(a)).toBe(true)
    expect(isCanonicalStart("Mon Dec  1 10:00:00 2026")).toBe(false)
    expect(startDiffers(a, "ps:1796378401")).toBe(true)
    expect(startDiffers(a, "linux:8a1e1c3e:5")).toBe(true)
    expect(startDiffers(a, a)).toBe(false)
    expect(startDiffers("Mon Dec  1 10:00:00 2026", a)).toBe(false)
    expect(startDiffers(a, "Mon Dec  1 19:00:00 2026")).toBe(false)
    expect(startDiffers(undefined, a)).toBe(false)
    expect(startDiffers(a, undefined)).toBe(false)
  })

  test("the host's TZ does not change the identity of a live process", async () => {
    const before = Bun.env.TZ
    try {
      Bun.env.TZ = "UTC0"
      const utc = await processStartedAt(process.pid)
      Bun.env.TZ = "JST-9"
      const tokyo = await processStartedAt(process.pid)
      expect(isCanonicalStart(utc)).toBe(true)
      expect(tokyo).toBe(utc)
      expect(startDiffers(utc, tokyo)).toBe(false)
    } finally {
      if (before === undefined) delete Bun.env.TZ
      else Bun.env.TZ = before
    }
  })

  test("a probe that cannot read the process proves nothing", async () => {
    // No process has pid 2^31 - 1 here, and on Linux /proc has no entry for it.
    expect(await processStartedAt(2_147_483_647)).toBeUndefined()
  })
})
