// Headless approval of a `delivery_land` merge. The user approves one merge in an interactive pi
// session with `delivery_approve`; the grant lives only in that pi process's memory, so a child
// process (a subagent runs as its own pi process in RPC mode) can neither mint nor replay one. A
// later `delivery_land` in the same process redeems a matching grant instead of asking. A grant
// binds the canonical forge host, the request, the reviewed head and the merge method, is used at
// most once, and expires on the monotonic clock, so a wall-clock change cannot extend it.

import type { LandAuthorization } from "../opencode/src/land.ts"

/** One approved merge. */
export type Grant = {
  /** The canonical forge API host, such as `github.com` or a configured GitLab host. */
  readonly host: string
  /** `owner/name#number`. */
  readonly resource: string
  /** The full head commit the user approved. */
  readonly head: string
  /** The merge method the user approved. */
  readonly merge: string
  /** Whether the user also approved enabling deletion-on-merge. */
  readonly setupAutoDelete: boolean
  /** When the grant stops being valid, on the store's monotonic clock in milliseconds. */
  readonly expiresAt: number
}

/** The longest a grant may live: one working day. */
export const MAX_TTL_MS = 24 * 60 * 60 * 1000
/** A grant's life when the caller names none. */
export const DEFAULT_TTL_MS = 60 * 60 * 1000

/** The grants of one pi process. */
export class ApprovalStore {
  readonly #grants: Grant[] = []
  /** `now` is a monotonic clock in milliseconds; a test passes its own. */
  constructor(readonly now: () => number = () => performance.now()) {}

  /** Records an approval for `ttlMs` (bounded to {@link MAX_TTL_MS}); a grant for the same request replaces the old one. */
  issue(grant: Omit<Grant, "expiresAt">, ttlMs = DEFAULT_TTL_MS): Grant {
    const life = Math.min(Math.max(1, ttlMs), MAX_TTL_MS)
    const issued: Grant = { ...grant, host: grant.host.toLowerCase(), expiresAt: this.now() + life }
    this.#drop((held) => held.host === issued.host && held.resource === issued.resource)
    this.#grants.push(issued)
    return issued
  }

  /**
   * Takes the grant that covers `request`, or returns undefined. A grant covers a request only on the
   * same host, request, head and merge method, and only if it approved deletion-on-merge when the
   * request sets it up. Expired grants are dropped; a redeemed grant is gone.
   */
  redeem(request: Pick<LandAuthorization, "host" | "resource" | "head" | "merge" | "setupAutoDelete">): Grant | undefined {
    const now = this.now()
    this.#drop((held) => held.expiresAt <= now)
    const index = this.#grants.findIndex(
      (held) =>
        held.host === request.host.toLowerCase() &&
        held.resource === request.resource &&
        held.head === request.head &&
        held.merge === request.merge &&
        (held.setupAutoDelete || !request.setupAutoDelete),
    )
    if (index === -1) return undefined
    const [grant] = this.#grants.splice(index, 1)
    return grant
  }

  /**
   * Puts back a redeemed grant whose land refused before it wrote anything, so a retry needs no new
   * approval. It keeps its expiry, and a newer grant for the same request wins.
   */
  restore(grant: Grant): void {
    if (grant.expiresAt <= this.now()) return
    if (this.#grants.some((held) => held.host === grant.host && held.resource === grant.resource)) return
    this.#grants.push(grant)
  }

  /** The grants still valid, for a status line or a test. */
  active(): readonly Grant[] {
    const now = this.now()
    return this.#grants.filter((held) => held.expiresAt > now)
  }

  #drop(matches: (grant: Grant) => boolean) {
    for (let index = this.#grants.length - 1; index >= 0; index--) {
      const held = this.#grants[index]
      if (held !== undefined && matches(held)) this.#grants.splice(index, 1)
    }
  }
}

/** The store of this pi process: every delivery tool in the process shares it. */
export const processApprovals = new ApprovalStore()
