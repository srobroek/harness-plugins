export type Workload = { id: string; seed: number; docs: number; queries: number; repeat: number; terms: number }
export const WORKLOADS: Workload[]
export const HOLDOUT: Workload[]
export const ALL_WORKLOADS: Workload[]
export const STRATA: Record<string, string>
export function build(w: Workload): { docs: string[][]; queries: string[][] }
export function checksum(results: number[][]): number
