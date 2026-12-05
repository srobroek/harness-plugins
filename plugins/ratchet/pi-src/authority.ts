/**
 * Approval authority. Any file in the run worktree is writable by the agent's shell, so disk cannot hold
 * authority. It lives only in this object, in the memory of the extension process: a random key made on
 * load, and for each approval the HMAC of the digest of the exact approved snapshot (config, command,
 * frozen-input hashes, split, budgets). The snapshot object is kept in memory too and every launch runs
 * from it, never from a re-read of the config file. After a reload the key is gone, so every approval is
 * gone and the user must approve again. Persisted state is never treated as approval.
 */

import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import { canonicalJson } from "./approvals.ts"
import type { RunConfig } from "./config.ts"
import type { FrozenHashes, WorktreeIdentity } from "./workspace.ts"

export type ApprovalScope = "pilot" | "run"

/** What the user confirmed. Everything a launch needs from the config comes from here. */
export type ApprovedSnapshot = {
  scope: ApprovalScope
  config: RunConfig
  /** Content hashes of the frozen files at approval. */
  frozen: FrozenHashes
  split: { train: string[]; test: string[] } | null
  budgets: Record<string, number>
  /** The baseline commit and the run worktree the approval was given for. */
  baselineSha: string
  worktree: { path: string; identity: WorktreeIdentity }
  /** The approval key (digest of the packet and the frozen hashes) the user saw. */
  packetKey: string
  /** Where finish pushes and opens the pull request, as the user saw it. Null: none, or `pr` is off. */
  destination?: string | null
}

const deepFreeze = <T>(v: T): T => {
  if (typeof v === "object" && v !== null && !Object.isFrozen(v)) {
    Object.freeze(v)
    for (const x of Object.values(v)) deepFreeze(x)
  }
  return v
}

const digest = (s: ApprovedSnapshot): string => createHash("sha256").update(canonicalJson(s)).digest("hex")

export class ApprovalAuthority {
  readonly #key = randomBytes(32)
  readonly #records = new Map<string, { mac: Buffer; snapshot: ApprovedSnapshot }>()

  #mac(s: ApprovedSnapshot): Buffer {
    return createHmac("sha256", this.#key).update(digest(s)).digest()
  }

  /** Record the user's confirmation of `snapshot`. The snapshot is copied and frozen. */
  record(run: string, snapshot: ApprovedSnapshot): void {
    const copy = deepFreeze(structuredClone(snapshot))
    this.#records.set(`${run}\u0000${snapshot.scope}`, { mac: this.#mac(copy), snapshot: copy })
  }

  /** The approved snapshot, or undefined when none was recorded in this process or its MAC no longer matches. */
  verify(run: string, scope: ApprovalScope): ApprovedSnapshot | undefined {
    const rec = this.#records.get(`${run}\u0000${scope}`)
    if (!rec) return undefined
    const now = this.#mac(rec.snapshot)
    return now.length === rec.mac.length && timingSafeEqual(now, rec.mac) ? rec.snapshot : undefined
  }

  revoke(run: string, scope?: ApprovalScope): void {
    for (const s of scope ? [scope] : (["pilot", "run"] as const)) this.#records.delete(`${run}\u0000${s}`)
  }
}

/** Whether the config the plugin would run now equals the approved one. */
export const sameConfig = (approved: RunConfig, current: unknown): boolean => canonicalJson(approved) === canonicalJson(current)
