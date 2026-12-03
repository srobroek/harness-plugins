/**
 * Machine choice: the machine with the most spare CPU after its load and the lanes already placed
 * there, among those with enough free disk. The limits are built-in defaults that only arguments
 * override; remote-workers keeps no settings of its own.
 */

import { DEFAULT_CPUS_PER_LANE, DEFAULT_MAX_LOAD_PER_CPU, DEFAULT_MIN_FREE_GIB, type Limits, type Probe } from "./doctor.ts"

export type Candidate = { machine: string; probe?: Probe; error?: string }

export type PickOptions = Limits & {
  /** Lanes already placed, by machine label. */
  lanes?: Readonly<Record<string, number>>
}

export type Ranked = { machine: string; headroomCpus: number; loadPerCpu: number; freeGiB: number; lanes: number }
export type Rejected = { machine: string; reason: string }

export type Pick = { machine?: string; ranked: Ranked[]; rejected: Rejected[] }

/** A finite, non-negative number, or why not. */
function limitProblem(name: string, value: number | undefined, positive: boolean): string | undefined {
  if (value === undefined) return undefined
  return Number.isFinite(value) && (positive ? value > 0 : value >= 0) ? undefined : `${name} must be a ${positive ? "positive" : "non-negative"} number`
}

/** Ranks the probed machines; `machine` is the best one, absent when none qualifies. */
export function pickMachine(candidates: readonly Candidate[], options: PickOptions = {}): Pick {
  const invalid =
    limitProblem("minFreeGiB", options.minFreeGiB, false) ??
    limitProblem("maxLoadPerCpu", options.maxLoadPerCpu, true) ??
    limitProblem("cpusPerLane", options.cpusPerLane, false) ??
    Object.entries(options.lanes ?? {})
      .map(([label, count]) => (Number.isInteger(count) && count >= 0 ? undefined : `lanes.${label} must be a non-negative integer`))
      .find((entry) => entry !== undefined)
  if (invalid !== undefined) return { ranked: [], rejected: candidates.map((entry) => ({ machine: entry.machine, reason: invalid })) }
  const minFreeGiB = options.minFreeGiB ?? DEFAULT_MIN_FREE_GIB
  const maxLoadPerCpu = options.maxLoadPerCpu ?? DEFAULT_MAX_LOAD_PER_CPU
  const cpusPerLane = options.cpusPerLane ?? DEFAULT_CPUS_PER_LANE
  const ranked: Ranked[] = []
  const rejected: Rejected[] = []
  for (const candidate of candidates) {
    const probe = candidate.probe
    if (probe === undefined) {
      rejected.push({ machine: candidate.machine, reason: candidate.error ?? "not probed" })
      continue
    }
    if (probe.load === undefined || probe.cpus === undefined || probe.cpus <= 0 || probe.diskKb === undefined) {
      rejected.push({ machine: candidate.machine, reason: "the probe has no load, CPU count or free disk" })
      continue
    }
    const lanes = options.lanes !== undefined && Object.hasOwn(options.lanes, candidate.machine) ? (options.lanes[candidate.machine] ?? 0) : 0
    const freeGiB = probe.diskKb / 1024 / 1024
    const used = probe.load + (lanes + 1) * cpusPerLane
    const loadPerCpu = used / probe.cpus
    if (freeGiB < minFreeGiB) {
      rejected.push({ machine: candidate.machine, reason: `${freeGiB.toFixed(1)} GiB free, below ${minFreeGiB} GiB` })
      continue
    }
    if (loadPerCpu > maxLoadPerCpu) {
      rejected.push({
        machine: candidate.machine,
        reason: `one more lane makes ${loadPerCpu.toFixed(2)} load per CPU, above ${maxLoadPerCpu}`,
      })
      continue
    }
    ranked.push({
      machine: candidate.machine,
      headroomCpus: Math.round((probe.cpus * maxLoadPerCpu - used) * 100) / 100,
      loadPerCpu: Math.round(loadPerCpu * 100) / 100,
      freeGiB: Math.round(freeGiB * 10) / 10,
      lanes,
    })
  }
  ranked.sort((a, b) => b.headroomCpus - a.headroomCpus || a.machine.localeCompare(b.machine))
  return { ...(ranked[0] === undefined ? {} : { machine: ranked[0].machine }), ranked, rejected }
}
