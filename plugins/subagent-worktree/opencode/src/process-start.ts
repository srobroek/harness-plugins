/**
 * A canonical identity for when a process started, so a reused pid is not taken for the process that recorded it.
 * A stamp is versioned: `linux:<boot id>:<start ticks>` (field 22 of `/proc/<pid>/stat`, ticks since that boot) or
 * `ps:<epoch seconds>` (`ps -o lstart=` read under the C locale in UTC). Any other text, including the local-time
 * `lstart` text older releases recorded, is not comparable.
 */
import { readFile } from "node:fs/promises"
import { supervise } from "@srobroek/opencode-lib/subprocess"

const CANONICAL = /^(linux:[0-9a-f-]+:\d+|ps:\d+)$/

/** Whether `stamp` is a canonical start identity this release can compare. */
export function isCanonicalStart(stamp: string | undefined): stamp is string {
  return stamp !== undefined && CANONICAL.test(stamp)
}

/**
 * Whether the process now at a pid is another one than the holder that recorded `recorded`: true only when both
 * stamps are canonical and differ. A legacy or unreadable stamp proves nothing, so the holder counts as alive.
 */
export function startDiffers(recorded: string | undefined, now: string | undefined): boolean {
  return isCanonicalStart(recorded) && isCanonicalStart(now) && recorded !== now
}

/** Field 22 (starttime) of a `/proc/<pid>/stat` line; the command name in field 2 may hold spaces and parentheses. */
export function statStartTicks(stat: string): string | undefined {
  const close = stat.lastIndexOf(")")
  if (close < 0) return undefined
  // Fields from 3 on follow the closing parenthesis; starttime is field 22, so the 20th of them.
  const ticks = stat.slice(close + 1).trim().split(/\s+/)[19]
  return ticks !== undefined && /^\d+$/.test(ticks) ? ticks : undefined
}

/** The Linux stamp for a boot id and a `/proc/<pid>/stat` line, or undefined when either cannot be read. */
export function linuxStart(bootId: string, stat: string): string | undefined {
  const boot = bootId.trim().toLowerCase()
  const ticks = statStartTicks(stat)
  return /^[0-9a-f-]+$/.test(boot) && ticks !== undefined ? `linux:${boot}:${ticks}` : undefined
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]

/** The stamp for `ps -o lstart=` output read with `LC_ALL=C` and `TZ=UTC0` (`Mon Dec  1 10:00:00 2026`). */
export function psStart(lstart: string): string | undefined {
  const match = /^[A-Z][a-z]{2} ([A-Z][a-z]{2}) +(\d{1,2}) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/.exec(lstart.trim())
  if (!match) return undefined
  const [, month, day, hours, minutes, seconds, year] = match
  const index = MONTHS.indexOf(month as string)
  if (index < 0) return undefined
  const at = Date.UTC(Number(year), index, Number(day), Number(hours), Number(minutes), Number(seconds))
  return Number.isNaN(at) ? undefined : `ps:${at / 1_000}`
}

const PS_TIMEOUT_MS = 5_000

/** `ps -o lstart=` for `pid` with the locale and time zone pinned, so the text does not depend on the host's. */
async function psLstart(pid: number): Promise<string | undefined> {
  const child = Bun.spawn(["ps", "-o", "lstart=", "-p", String(pid)], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: { ...Bun.env, LC_ALL: "C", LANG: "C", TZ: "UTC0" },
  })
  const run = await supervise(child, { timeoutMs: PS_TIMEOUT_MS })
  return run.kind === "exited" && run.exitCode === 0 ? run.stdout : undefined
}

/** The canonical start identity of process `pid`, or undefined when it cannot be read (which proves nothing). */
export async function processStartedAt(pid: number, platform: NodeJS.Platform = process.platform): Promise<string | undefined> {
  try {
    if (platform === "linux") {
      const [boot, stat] = await Promise.all([readFile("/proc/sys/kernel/random/boot_id", "utf8"), readFile(`/proc/${pid}/stat`, "utf8")])
      return linuxStart(boot, stat)
    }
    const lstart = await psLstart(pid)
    return lstart === undefined ? undefined : psStart(lstart)
  } catch {
    return undefined
  }
}
