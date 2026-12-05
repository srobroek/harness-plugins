import { realpath, stat } from "node:fs/promises"
import { homedir, hostname } from "node:os"
import { join, resolve } from "node:path"
import { Plugin } from "@opencode/plugin"
import type { Context } from "@opencode/plugin/promise/plugin"
import { type Result, Error as ToolError } from "@opencode/plugin/promise/tool"
import { toJsonSchema, withOptionalString } from "@srobroek/opencode-lib/tool-schema"
import { readClaim, removeClaim, writeClaim } from "@srobroek/opencode-lib/worktree-claims"
import { holdsState, lockedWrite } from "@srobroek/opencode-lib/worktree-locks"
import { createGit, type Git, type Runner, spawnRunner } from "./git.ts"
import {
  annotation,
  blockingReservation,
  branchRef,
  childState,
  containingWorktree,
  decideIsolation,
  decideMerge,
  decideWriterGuard,
  FENCED_REASON,
  findWorktree,
  formatLaneList,
  isConflict,
  isRunning,
  LANE_PREFIX,
  type Lane,
  type LaneReport,
  laneKey,
  laneStoreKey,
  liveness,
  MERGE_TOOL,
  mergeArgs,
  type Options,
  parseLane,
  parseModel,
  parseWorktrees,
  planStart,
  RESERVATION_MS,
  type Reservation,
  readOptions,
  readSubagentInput,
  reservationStatus,
  resumeWorktreeNote,
  rewritePrompt,
  SESSION_LOOKUP_MS,
  SUBAGENT_TOOL,
  type SubagentInput,
  sessionIsReadOnly,
  shouldRemove,
  startPrompt,
  tail,
  UNBORN_NOTE,
  WORKTREE_PARAM,
  WORKTREE_PARAM_DESCRIPTION,
  type WriterSession,
  withoutWorktree,
  worktreeForBranch,
  worktreeName,
  writerRefusal,
} from "./lane.ts"
import { createLifecycle, type Lifecycle, toMillis } from "./lifecycle.ts"
import { processStartedAt } from "./process-start.ts"
import {
  type CallRef,
  callIdentity,
  decideForceClear,
  decideRelease,
  type FenceEntry,
  type Holder,
  holderLiveness,
  type InFlight,
  inFlightKey,
  inFlightPrefix,
  inFlightRefusal,
  parseInFlight,
  parseRelease,
  parseReleasing,
  type Release,
  type ReleaseFacts,
  type Releasing,
  releaseKey,
  releasingKey,
} from "./release.ts"

export * from "./git.ts"
export * from "./lane.ts"
export * from "./release.ts"

export const MERGE_DESCRIPTION =
  "Merge a subagent's worktree branch back, report one lane, or list every active lane.\n" +
  "The subagent tool result names the lane (branch, base, sessionID). " +
  'method "wt-merge" runs `wt merge <target> --no-squash --no-ff --no-hooks` from the subagent worktree, keeping its commits, ' +
  "and removes the worktree on success; a conflict keeps the worktree and reports the output. " +
  "The worktree must be committed and clean, and the target checkout must have no uncommitted or untracked changes to files the lane changes. " +
  'method "keep" (with reason) records that an unmerged lane is kept on purpose, so the idle gate stops nudging about it. method "none" only reports the lane status. method "list" (no sessionID) reports every active lane in the project ' +
  "with commits ahead, uncommitted changes, and orphaned lanes; missing worktrees move their child sessions back. " +
  'method "release" (with reason) hands the lane of a stopped writer that you or one of your subagents spawned to the next writer spawned into its worktree; the worktree stays: ' +
  "the writer's session must be deleted, archived, idle for releaseIdleMinutes, or quiet that long (it is then interrupted), and the worktree clean and pushed; " +
  'with forceClearMarker it only clears the fence a dead process left for that writer. ' +
  'method "unfence" clears the fence of your lane when its child is not running.'

export const SWEEP_TOOL = "subagent_worktree_sweep"

export const SWEEP_DESCRIPTION =
  "Report, or on request remove, finished agent lanes. Runs only when called.\n" +
  'Each active lane whose subagent session is deleted or archived is checked as `finalize` checks it: not running, clean, no stash or operation, ' +
  'and its tip is the lane base, or an ancestor of origin/main, or a delivery landing record, or the head a merge into a local target recorded, while it is still HEAD and that branch still contains it. Mode "report" (default) lists what would be removed and what is kept, and why. ' +
  'Mode "prune" removes the removable ones through `finalize`, never forced, and touches no remote branch.'

export const SWEEP_INPUT = {
  type: "object",
  additionalProperties: false,
  properties: { mode: { type: "string", enum: ["report", "prune"] } },
} as const

export const MERGE_INPUT = {
  type: "object",
  additionalProperties: false,
  required: ["method"],
  properties: {
    sessionID: {
      type: "string",
      description: 'From the subagent tool result; required unless method is "list"',
    },
    method: { type: "string", enum: ["wt-merge", "none", "list", "keep", "release", "unfence"] },
    target: { type: "string", description: "Defaults to the lane's base branch" },
    reason: { type: "string", description: 'Why the lane is kept (method "keep") or the writer released (method "release")' },
    forceClearMarker: {
      type: "boolean",
      description: 'Method "release" only: clear the release marker and in-flight entries a dead process left for this writer, instead of releasing it',
    },
  },
} as const

type MergeInput = {
  sessionID?: string
  method: "wt-merge" | "none" | "list" | "keep" | "release" | "unfence"
  target?: string
  reason?: string
  forceClearMarker?: boolean
}

type Session = {
  id: string
  parentID?: string
  projectID: string
  model?: { id: string; providerID: string; variant?: string }
  location: { directory: string }
  /** Rules evaluated after the agent's; children are created with their parent's. */
  permissions?: unknown
}

type AgentInfo = { id: string; name?: string; mode?: string; model?: Session["model"]; permissions?: unknown }

/** Test seams; the host never passes these. */
export type Overrides = {
  run?: Runner
  suffix?: () => string
  lookupMs?: number
  directoryExists?: (path: string) => Promise<boolean>
  now?: () => number
  reserveMs?: number
  debounceMs?: number
  commonDir?: (directory: string) => Promise<string | undefined>
  lock?: Parameters<typeof createLifecycle>[0]["lock"]
  /** Test seam: receives the lifecycle, so a test can await `settle()` instead of sleeping. */
  lifecycle?: (lifecycle: Lifecycle) => void
  /** How long an admission waits for a release in progress before it refuses. */
  admitWaitMs?: number
  /** Whether a process on this machine is alive (default: `process.kill(pid, 0)`). */
  pidAlive?: (pid: number) => boolean
  /** The canonical start identity of process `pid` (see `process-start.ts`), or undefined when it cannot be read. */
  processStarted?: (pid: number) => Promise<string | undefined>
}

const directoryExists = async (path: string) => {
  try { return (await stat(path)).isDirectory() } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false
    throw error
  }
}

const TIMED_OUT = Symbol("timed out")
/** How long an admission of a writer waits for a release of it in progress, and how often it looks again. */
const ADMIT_WAIT_MS = 5_000
const ADMIT_POLL_MS = 50

/** Whether process `pid` exists: a permission error means it does, only another user owns it. */
const processAlive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH"
  }
}

const randomSuffix = () => crypto.randomUUID().slice(0, 6)

/** The real path, or the resolved one when it does not exist. */
const normalize = (path: string) => realpath(path).catch(() => resolve(path))

function appendContent(content: Result["content"], note: string): Result["content"] {
  if (content === undefined) return note
  if (typeof content === "string") return `${content}\n\n${note}`
  return [...content, { type: "text", text: note }]
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function createLanes(
  ctx: Context,
  options: Options,
  git: Git,
  suffix: () => string,
  lookupMs = SESSION_LOOKUP_MS,
  exists = directoryExists,
  now: () => number = Date.now,
  reserveMs = RESERVATION_MS,
  debounceMs?: number,
  commonDirOverride?: (directory: string) => Promise<string | undefined>,
  lock?: Parameters<typeof createLifecycle>[0]["lock"],
  admitWaitMs = ADMIT_WAIT_MS,
  pidAlive: (pid: number) => boolean = processAlive,
  processStarted: (pid: number) => Promise<string | undefined> = processStartedAt,
) {
  /**
   * The lane `child` writes in. A lane keeps the key of the child it was made for (`id`), so a lane handed over to
   * `child` is found by its `child` field; a key whose lane now names another child is not `child`'s lane any more.
   */
  const load = async (child: string): Promise<Lane | undefined> => {
    const own = parseLane(await ctx.storage.get(laneKey(child)))
    if (own !== undefined) return own.child === child ? own : undefined
    return (await scan()).find((lane) => lane.child === child)
  }
  /** Whether `lane` is a stale copy: its record now names another writer, so it may not be written again. */
  const superseded = async (lane: Lane) => {
    const stored = parseLane(await ctx.storage.get(laneStoreKey(lane)))
    return stored !== undefined && stored.child !== lane.child
  }
  /** The repository's git common directory: where a lane's claim lives. Cached per checkout. */
  const commonDirs = new Map<string, string>()
  const commonDirOf = async (parentDir: string): Promise<string | undefined> => {
    const known = commonDirs.get(parentDir)
    if (known !== undefined) return known
    const found = commonDirOverride ? await commonDirOverride(parentDir) : await git.commonDir(parentDir)
    if (found !== undefined) commonDirs.set(parentDir, found)
    return found
  }

  const claims = (lane: Lane) => lane.state === "active" || lane.state === "removing"

  /** The git common dir of `checkout`, asked of git again (never the cache): a recorded checkout may be gone or another repository now. */
  const freshCommonDir = (checkout: string) => (commonDirOverride ? commonDirOverride(checkout) : git.commonDir(checkout))

  /**
   * The identity of the repository `checkout` belongs to, recorded on a lane made from it (`Lane.repository`). A lane is
   * not made without its common dir: an identity of a root commit alone would also match a clone with the same history.
   */
  const repositoryOf = async (checkout: string): Promise<NonNullable<Lane["repository"]>> => {
    const common = await commonDirOf(checkout)
    if (common === undefined) throw new Error(`cannot find the git common directory of ${checkout} to record the lane's repository`)
    const rootCommit = await git.rootCommit(checkout)
    return { commonDir: await normalize(common), ...(rootCommit === undefined ? {} : { rootCommit }) }
  }

  /**
   * The git common dir of `checkout` when it is a checkout of `lane`'s repository, else undefined. A recorded common dir
   * must match by real path; an identity without one matches by root commit; a lane without an identity (made before
   * identities were recorded) matches a checkout whose root commit is the one its base descends from, there.
   */
  const verifiedCommonDir = async (lane: Lane, checkout: string): Promise<string | undefined> => {
    const common = await freshCommonDir(checkout)
    if (common === undefined) return undefined
    const identity = lane.repository
    if (identity?.commonDir !== undefined) return (await normalize(common)) === identity.commonDir ? common : undefined
    const root = await git.rootCommit(checkout)
    if (root === undefined) return undefined
    const expected = identity?.rootCommit ?? (await git.rootCommit(checkout, lane.base))
    return root === expected ? common : undefined
  }

  /**
   * The lane's claim is what keeps every other remover (delivery) away from its worktree: written
   * while the lane is active or being removed, deleted when it is retired. A claim that cannot be written is an
   * error: an unclaimed lane would have a second remover.
   */
  const syncClaim = async (lane: Lane) => {
    const common = await commonDirOf(lane.parentDir)
    if (common === undefined) {
      if (claims(lane)) throw new Error(`subagent-worktree: cannot find the git common directory of ${lane.parentDir} to claim ${lane.directory}`)
      return
    }
    // Claim writes take the worktree's lock briefly (re-entrant inside a removal), so none lands between a remover's last look and its removal.
    const guard = <T>(write: () => T) => lockedWrite(common, lane.directory, { sessionID: lane.child, now, ...(lock ?? {}) }, write)
    const current = (read: ReturnType<typeof readClaim>) =>
      read.kind === "present" && read.value.sessionID === lane.child && read.value.branch === lane.branch
    // A claim that already names this lane needs no write, so no lock.
    if (claims(lane) && current(readClaim(common, lane.directory))) return
    // Under the same lock as a handover: a lane read before its writer was handed over must not take the claim back.
    await guard(async () => {
      if (await superseded(lane)) return
      if (!claims(lane)) return removeClaim(common, lane.directory)
      if (current(readClaim(common, lane.directory))) return
      writeClaim(common, {
        directory: lane.directory,
        branch: lane.branch,
        sessionID: lane.child,
        parentID: lane.parent,
        createdAt: now(),
      })
    })
  }

  /**
   * Store `lane` and its claim; resolves false, writing nothing, when its record now names another writer or when `guard`
   * returns false. `guard` runs synchronously on the line before the record write, after every awaited preparation step.
   */
  const save = async (lane: Lane, guard?: () => boolean): Promise<boolean> => {
    const write = async () => {
      // A copy read before a handover would put the old writer back: the record names the new one, so the copy is dropped.
      if (await superseded(lane)) {
        console.error(`subagent-worktree: not saving the lane of ${lane.child}: its worktree was handed to another writer`)
        return false
      }
      // Claim first when activating (no record without its claim), record first when retiring (no claim without its record).
      if (claims(lane)) await syncClaim(lane)
      // No await between the guard and the write: `storage.set` is called in the same synchronous turn.
      if (guard !== undefined && !guard()) return false
      await ctx.storage.set(laneStoreKey(lane), lane)
      if (!claims(lane)) await syncClaim(lane)
      return true
    }
    // The check and both writes run under the worktree's lock (re-entrant), which a handover holds from start to end.
    const common = await commonDirOf(lane.parentDir)
    return common === undefined ? write() : lockedWrite(common, lane.directory, { sessionID: lane.child, now, ...(lock ?? {}) }, write)
  }

  const getSession = (sessionID: string) =>
    ctx.session.get({ sessionID } as never).then(
      (session) => session as unknown as Session,
      () => undefined,
    )

  const getAgent = (agentID: string, directory: string) =>
    ctx.agent.get({ agentID, location: { directory } } as never).then(
      (output) => {
        const value = output as unknown as { data?: AgentInfo } | AgentInfo | undefined
        const agent = value && "data" in value ? value.data : (value as AgentInfo | undefined)
        return typeof agent?.id === "string" ? agent : undefined
      },
      () => undefined,
    )

  const assertSubagent = (event: { sessionID: string; agent: string; messageID: string; id: string }, agent: string) =>
    ctx.permission.assert({
      sessionID: event.sessionID,
      agent: event.agent,
      action: SUBAGENT_TOOL,
      resources: [agent],
      save: [agent],
      source: { type: "tool", messageID: event.messageID, id: event.id },
    } as never)

  const removeWorktree = async (projectID: string, directory: string, force: boolean) => {
    await ctx.worktree.remove({ projectID, directory, force } as never)
  }

  /** Create a worktree from `from` (the caller's checkout, or the worktree it named); the caller cleans it up if a later step fails. */
  const provision = async (parent: Session, description: string, from = parent.location.directory, named = false) => {
    const parentDir = from
    const ref = named ? "HEAD" : options.base
    const base = await git.commit(parentDir, ref)
    if (!base) throw new Error(`subagent-worktree: cannot resolve base ${ref} in ${parentDir}`)
    const target =
      ref !== "HEAD" && (await git.isLocalBranch(parentDir, ref)) ? ref : await git.branch(parentDir)
    const name = worktreeName(description, suffix())
    const created = await ctx.worktree.create({ projectID: parent.projectID, name, branch: base } as never)
    const directory = (created as { directory: string }).directory
    try {
      const repository = await repositoryOf(parentDir)
      let branch = await git.branch(directory)
      // OpenCode's git strategy checks out a detached HEAD; give the lane a branch to merge.
      if (!branch) {
        if (!(await git.createBranch(directory, name))) throw new Error(`cannot create branch ${name} in ${directory}`)
        branch = name
      }
      return { directory, branch, base, parentDir, ...(target ? { target } : {}), repository }
    } catch (error) {
      await removeWorktree(parent.projectID, directory, true).catch(() => {})
      throw error
    }
  }

  const createChild = async (event: { sessionID: string }, input: SubagentInput, agent: AgentInfo, parent: Session) => {
    const model = (input.model === undefined ? undefined : parseModel(input.model)) ?? agent.model ?? parent.model
    const created = await ctx.session.create({
      parentID: event.sessionID,
      title: input.description,
      agent: agent.id,
      ...(model ? { model } : {}),
    } as never)
    return (created as unknown as Session).id
  }

  /** The worktrees of the caller's repository, the one its directory is in, and the one `requested` names. */
  const locate = async (parentDir: string, requested: string) => {
    const porcelain = await git.worktrees(parentDir)
    const parsed = porcelain === undefined ? undefined : parseWorktrees(porcelain)
    const entries =
      parsed === undefined
        ? undefined
        : await Promise.all(parsed.map(async (entry) => ({ ...entry, directory: await normalize(entry.directory) })))
    const raw = requested.startsWith("~/") ? join(homedir(), requested.slice(2)) : requested
    const path = await normalize(resolve(parentDir, raw))
    const current = entries && containingWorktree(await normalize(parentDir), entries)?.directory
    return { lookup: findWorktree(requested, path, entries), current }
  }

  /**
   * The open sessions whose directory is `directory`, following pagination; undefined when the
   * lookup fails or does not finish within the lookup time (an incomplete answer is unknown).
   */
  const sessionsIn = async (projectID: string, directory: string): Promise<WriterSession[] | undefined> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<typeof TIMED_OUT>((done) => {
      timer = setTimeout(() => done(TIMED_OUT), lookupMs)
    })
    const within = <T>(work: Promise<T>) => Promise.race([work.catch(() => TIMED_OUT), timeout])
    try {
      const raws: Array<Record<string, unknown>> = []
      let query: Record<string, unknown> = { project: projectID, directory, archived: false, limit: 100 }
      for (;;) {
        const page = (await within(Promise.resolve(ctx.session.list(query as never)) as Promise<unknown>)) as
          | { data?: unknown; cursor?: { next?: string } }
          | typeof TIMED_OUT
        if (page === TIMED_OUT || !Array.isArray(page.data)) return undefined
        raws.push(...(page.data as Array<Record<string, unknown>>))
        const next = page.cursor?.next
        if (!next) break
        query = { cursor: next }
      }
      const sessions: WriterSession[] = []
      for (const raw of raws) {
        if (typeof raw.id !== "string") continue
        const time = (raw.time ?? {}) as Record<string, unknown>
        const busy = toMillis(time.busy)
        const idle = toMillis(time.idle)
        const session: WriterSession = {
          id: raw.id,
          ...(typeof raw.parentID === "string" ? { parentID: raw.parentID } : {}),
          ...(busy === undefined ? {} : { busy }),
          ...(idle === undefined ? {} : { idle }),
        }
        if (session.parentID !== undefined && isRunning(session)) {
          const agent = typeof raw.agent === "string" ? await within(getAgent(raw.agent, directory)) : undefined
          if (typeof agent === "symbol") return undefined
          session.readOnly = sessionIsReadOnly(agent?.permissions, raw.permissions)
        }
        sessions.push(session)
      }
      return sessions
    } finally {
      clearTimeout(timer)
    }
  }

  /** Skip notes by call identity (`callIdentity`), appended to that call's result by `after`. */
  const notes = new Map<string, string>()
  /** The claim generation each resuming call stamped, by call identity, so its end can tell another resume from its own. */
  const resumeGenerations = new Map<string, number>()

  /** This instance, as the holder of the fence entries it writes. `started` is filled in by `holder` before any write. */
  const self: Holder = { host: hostname(), pid: process.pid, instance: crypto.randomUUID() }
  let selfStarted: Promise<void> | undefined
  /** This instance as a holder, with its process's start time once the OS reported it. */
  const holder = async (): Promise<Holder> => {
    selfStarted ??= processStarted(self.pid).then(
      (started) => {
        if (started !== undefined) self.started = started
      },
      () => {},
    )
    await selfStarted
    return { ...self }
  }
  /** The liveness of the holder of a fence entry; `local` answers for an entry of this instance. */
  const livenessOf = async (value: unknown, local: () => boolean) => {
    await holder()
    const recorded = (value as { holder?: { host?: unknown; pid?: unknown } } | undefined)?.holder
    const pid = recorded?.host === self.host && typeof recorded.pid === "number" && recorded.pid !== self.pid ? recorded.pid : undefined
    const started = pid === undefined || !pidAlive(pid) ? undefined : await processStarted(pid).catch(() => undefined)
    return holderLiveness(recorded, self, { local, pidAlive, started: () => started })
  }
  /** Releases this instance runs, by child, with their marker's token: an admission here waits on its release instead of polling storage. */
  const releasing = new Map<string, { token: string; finished: Promise<void> }>()
  /**
   * The in-flight entries this instance registered, by call identity (`callIdentity`: caller session, message and
   * provider call id); only `execute.after` of that exact call, or the refusal of its admission, removes them.
   */
  const admitted = new Map<string, string[]>()
  /** Every key in `admitted`: whether this instance still holds an entry. */
  const heldKeys = new Set<string>()
  let fenceSequence = 0

  const removeEntry = async (key: string) => {
    await Promise.resolve(ctx.storage.remove(key)).catch((error: unknown) => {
      console.error(`subagent-worktree: could not remove the in-flight entry ${key}:`, errorMessage(error))
    })
  }
  /** Call `ref` ended (or was refused): its in-flight entries go, and no other call's. */
  const forget = async (ref: CallRef) => {
    const identity = callIdentity(ref)
    const keys = admitted.get(identity)
    if (keys === undefined) return
    admitted.delete(identity)
    for (const key of keys) {
      heldKeys.delete(key)
      await removeEntry(key)
    }
  }
  const unregister = async (ref: CallRef, key: string) => {
    const identity = callIdentity(ref)
    const rest = (admitted.get(identity) ?? []).filter((held) => held !== key)
    if (rest.length > 0) admitted.set(identity, rest)
    else admitted.delete(identity)
    heldKeys.delete(key)
    await removeEntry(key)
  }

  /**
   * The admitted executions of `child` that may still run: every entry but those whose holder is proven dead. Host
   * idle state never clears one (see `InFlight`). An unreadable entry counts.
   */
  const undrained = async (child: string): Promise<Pick<InFlight, "kind" | "call">[]> => {
    const found: { key: string; value: unknown }[] = []
    let after: string | undefined
    do {
      const page = await ctx.storage.scan({ prefix: inFlightPrefix(child), ...(after === undefined ? {} : { after }) } as never)
      found.push(...(page.entries as { key: string; value: unknown }[]))
      after = page.next
    } while (after !== undefined)
    const left: Pick<InFlight, "kind" | "call">[] = []
    for (const { key, value } of found) {
      const entry = parseInFlight(value)
      if (entry === undefined) {
        left.push({ kind: "tool", call: key })
        continue
      }
      if ((await livenessOf(value, () => heldKeys.has(key))) !== "dead") left.push({ kind: entry.kind, call: entry.call })
    }
    return left
  }

  /**
   * Run `work` as a release of `child` fenced against the writer's execution (see `InFlight` in `release.ts`). The
   * marker is written and read back before `work` reads the writer's state, and `work` writes the record only through
   * `commit`, which declines (with the reason) once the marker is no longer this release's, or while an admitted
   * execution of the writer may still run. The marker never expires: it goes in `finally`, once the record is
   * published or the release is known to have written none. A host that does not keep the marker cannot fence the
   * writer, so the release is refused. The caller holds the worktree's lock.
   */
  const fencedRelease = async <T>(
    child: string,
    refuse: (why: string) => T,
    work: (commit: (record: Release) => Promise<string | undefined>) => Promise<T>,
  ): Promise<T> => {
    const marker: Releasing = { child, token: `${self.instance}-${++fenceSequence}`, at: now(), holder: await holder() }
    const ours = async () => parseReleasing(await ctx.storage.get(releasingKey(child)))?.token === marker.token
    let done = () => {}
    const finished = new Promise<void>((resolve) => {
      done = resolve
    })
    const local = { token: marker.token, finished }
    releasing.set(child, local)
    /** `writing`: the record write started and did not return, so whether it was published is not known yet. */
    let phase = "none" as "none" | "writing" | "written"
    try {
      try {
        await ctx.storage.set(releasingKey(child), marker)
        if (!(await ours())) return refuse(`the host did not keep the release marker of ${child}, so the release cannot fence its execution`)
      } catch (error) {
        return refuse(`cannot store the release marker of ${child}, so the release cannot fence its execution: ${errorMessage(error)}`)
      }
      return await work(async (record) => {
        if (!(await ours())) return `another release of ${child} replaced this release's fence; release again`
        // After the marker: an admission registered before it is seen here; one after it sees the marker.
        const pending = inFlightRefusal(await undrained(child))
        if (pending !== undefined) return pending
        phase = "writing"
        await ctx.storage.set(releaseKey(child), record)
        phase = "written"
        return undefined
      })
    } finally {
      let settled = phase !== "writing"
      if (!settled) {
        // The record write failed: clear the marker only once a read shows whether the record was published.
        settled = await Promise.resolve(ctx.storage.get(releaseKey(child))).then(
          () => true,
          () => false,
        )
      }
      if (settled && (await ours().catch(() => false))) {
        await Promise.resolve(ctx.storage.remove(releasingKey(child))).catch((error: unknown) => {
          console.error(`subagent-worktree: could not remove the release marker of ${child}:`, errorMessage(error))
        })
      } else if (!settled) {
        console.error(`subagent-worktree: kept the release marker of ${child}: cannot tell whether its release record was written`)
      }
      if (releasing.get(child) === local) releasing.delete(child)
      done()
    }
  }

  /** Whether `session` is a root session (no parent). */
  const admissionState = async (session: string) => {
    const facts = await writerFacts(session)
    return { root: facts.state !== "unknown" && facts.state !== "deleted" && facts.parentID === undefined }
  }

  /**
   * Admit an execution of `child` (its own tool call, or a `subagent` call that resumes it): its release record when it
   * was released, else undefined. The call is registered under `inFlightKey` (its session, message, call id and a token
   * of its own) before the marker is read, then the record, so a release either sees the call or the call sees the
   * release (see `InFlight`). While a marker stands, of any age, the call waits up to `admitWaitMs`, then refuses. An
   * admitted call keeps its entry until `execute.after` of that exact call, or until its process is gone.
   */
  const admitExecution = async (entry: Omit<InFlight, "holder" | "token">): Promise<Release | undefined> => {
    const { child } = entry
    const ref: CallRef = { session: entry.session, message: entry.message, call: entry.call }
    const identity = callIdentity(ref)
    const deadline = Date.now() + admitWaitMs
    for (;;) {
      const token = `${self.instance}-${++fenceSequence}`
      const key = inFlightKey(child, ref, token)
      admitted.set(identity, [...(admitted.get(identity) ?? []), key])
      heldKeys.add(key)
      await ctx.storage.set(key, { ...entry, token, holder: await holder() } satisfies InFlight)
      const marker = await ctx.storage.get(releasingKey(child))
      const released = parseRelease(await ctx.storage.get(releaseKey(child)))
      if (released) {
        await unregister(ref, key)
        return released
      }
      if (marker === undefined || marker === null) return undefined
      // A release is in progress, or one that did not finish left its marker: never admitted while it stands.
      await unregister(ref, key)
      const left = deadline - Date.now()
      if (left <= 0) {
        throw new Error(
          `subagent-worktree: a release of ${child} is in progress, so it may not run now; try again once the release ends. A release whose process died leaves its marker: its parent clears it with method "release" and forceClearMarker.`,
        )
      }
      const local = releasing.get(child)?.finished
      let timer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([
        ...(local ? [local] : []),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, local ? left : Math.min(ADMIT_POLL_MS, left))
        }),
      ])
      clearTimeout(timer)
    }
  }

  /** What changed in `directory` since a release recorded `head`: uncommitted changes, unpushed commits or another HEAD; undefined when nothing did. */
  const treeSince = async (directory: string, head: string): Promise<string | undefined> => {
    const porcelain = await git.porcelain(directory)
    if (porcelain === undefined) return "the worktree cannot be read"
    if (porcelain !== "") return "the worktree has uncommitted changes"
    const unpushed = await git.unpushed(directory)
    if (unpushed !== 0) return unpushed === undefined ? "the worktree's branch has no upstream" : "the worktree has commits not pushed to its upstream"
    const now = await git.head(directory)
    return now === head ? undefined : `HEAD moved from ${head.slice(0, 12)} to ${now === undefined ? "an unreadable commit" : now.slice(0, 12)}`
  }

  /**
   * Bind the worktree to `child`, the writer `parent` just moved into it. The caller holds the worktree's lock
   * (`spawnInto`). When the worktree's active lane belongs to a released writer, that lane becomes `child`'s in one
   * write of the same record: `child`, `parent` and `handedOver` change, the key (`id`) does not, so the worktree
   * never has two lanes and nothing needs undoing. The write is a compare-and-set: it happens only while the
   * record still names the released writer and the worktree is clean, pushed and at the released HEAD. A lane
   * that was handed over before takes a new writer only through a release of its current writer.
   */
  const handOver = async (directory: string, child: string, parent: string): Promise<string | undefined> => {
    let owned: Lane | undefined
    for (const lane of await scan()) {
      if (lane.state === "active" && (await normalize(lane.directory)) === directory) owned = lane
    }
    if (owned === undefined || owned.child === child) return
    let release = parseRelease(await ctx.storage.get(releaseKey(owned.child)))
    if (release === undefined) {
      // No manual release: release the lane here when its writer stopped (see `release.ts`), or keep it, with the reason.
      const auto = await releaseOnSpawn(owned, directory, parent)
      if ("reason" in auto) {
        if (owned.handedOver === undefined) return `subagent-worktree: the lane of ${directory} stays with ${owned.child}: ${auto.reason}.`
        throw new Error(`${directory} was handed to ${owned.child}, whose lane it is, and it was not released: ${auto.reason}. Send ${owned.child} a follow-up (pass sessionID: "${owned.child}"), or release ${owned.child} first.`)
      }
      release = auto.release
    }
    if (release.directory !== directory) {
      if (owned.handedOver === undefined) return
      throw new Error(
        `${directory} was handed to ${owned.child}, whose lane it is. Send ${owned.child} a follow-up (pass sessionID: "${owned.child}"), or release ${owned.child} first.`,
      )
    }
    // The re-proof sits directly before the write, under the same lock: the successor takes over the worktree that was released.
    const drift = await treeSince(directory, release.head)
    if (drift !== undefined) {
      // The release no longer describes the worktree: void it, so the old lane stays and can be released again.
      await ctx.storage.remove(releaseKey(release.child))
      throw new Error(`${drift} since ${release.child} was released, so its lane was not handed over. Check ${directory}, then release ${release.child} again`)
    }
    const common = await commonDirOf(owned.parentDir)
    if (common === undefined) throw new Error(`cannot find the git common directory of ${owned.parentDir} to claim ${directory}`)
    const next: Lane = { ...owned, id: owned.id ?? owned.child, child, parent, handedOver: { from: owned.child, at: now() } }
    const from = owned
    await lockedWrite(common, directory, { sessionID: child, now, ...(lock ?? {}) }, async () => {
      const stored = parseLane(await ctx.storage.get(laneStoreKey(from)))
      if (stored?.state !== "active" || stored.child !== from.child) {
        throw new Error(`the lane of ${directory} no longer belongs to the released ${from.child}${stored ? ` (it names ${stored.child})` : ""}`)
      }
      // The claim names the new writer first: no lane record without its claim.
      writeClaim(common, { directory, branch: next.branch, sessionID: child, parentID: parent, createdAt: now() })
      try {
        // The one write that hands the lane over.
        await ctx.storage.set(laneStoreKey(from), next)
      } catch (error) {
        // The record still names the released writer: its claim goes back through the normal sync, under the lock this
        // write holds. A restart here leaves the same state, and the old lane's next claim sync does the same.
        await syncClaim(from).catch((sync) => console.error(`subagent-worktree: could not put back the claim of ${from.child}:`, errorMessage(sync)))
        throw error
      }
    })
    // Audit only: nothing reads `to` to decide anything.
    await ctx.storage.set(releaseKey(release.child), { ...release, to: child }).catch((error) => {
      console.error(`subagent-worktree: could not record the handover of ${release.child} to ${child}:`, errorMessage(error))
    })
    return undefined
  }

  /**
   * Release `owned`'s writer for the writer `parent` is spawning into `directory`, without a manual release call: only
   * when `decideRelease` (mode `spawn`) allows it, so a running writer, a dirty or unpushed worktree or another lineage
   * keeps the lane. The caller holds the worktree's lock. Nothing is interrupted and the worktree stays.
   */
  const releaseOnSpawn = async (owned: Lane, directory: string, parent: string): Promise<{ release: Release } | { reason: string }> =>
    fencedRelease(owned.child, (reason): { release: Release } | { reason: string } => ({ reason }), async (commit) => {
      const decision = decideRelease(await releaseFacts(owned.child, owned, parent, directory, owned.parentDir, "spawn"))
      if (!decision.release) return { reason: decision.reason }
      const head = await git.head(directory)
      if (head === undefined) return { reason: `cannot read HEAD in ${directory}` }
      const record: Release = { child: owned.child, directory, by: parent, at: now(), head, reason: `released on spawn: ${decision.why}` }
      const declined = await commit(record)
      return declined === undefined ? { release: record } : { reason: declined }
    })

  /** Worktrees reserved by an in-flight writer spawn, by canonical path; see `Reservation`. */
  const reservations = new Map<string, Reservation>()
  /** The reservation each call took, by call identity (`callIdentity`), with its token: only that call's end touches it. */
  const reservedBy = new Map<string, { directory: string; token: string }>()
  let sequence = 0

  /** Whether a session's latest execution has started, as `session.get` reports `time.busy`. */
  const hasStarted = async (child: string) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<typeof TIMED_OUT>((done) => {
      timer = setTimeout(() => done(TIMED_OUT), lookupMs)
    })
    try {
      const session = await Promise.race([getSession(child), timeout])
      // No answer in time is unknown: keep the reservation until it expires, but do not hang.
      return session !== TIMED_OUT && (session as { time?: { busy?: unknown } } | undefined)?.time?.busy !== undefined
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Take the reservation on `directory` for the call with identity `call`, or refuse. A reservation whose child was
   * observed busy is dropped: the live-writer lookup covers it from then on. No await separates the
   * blocking check from the set, so concurrent spawns cannot both reserve.
   */
  /**
   * Drop the reverse entry of whichever call held `directory` before it is replaced or deleted, so a
   * writer interrupted without `execute.after` leaves no `reservedBy` entry behind. The token is
   * `<call>#<sequence>`, so the holder's call identity is the token up to its last `#`.
   */
  const displace = (directory: string) => {
    const prior = reservations.get(directory)
    if (!prior) return
    const call = prior.token.slice(0, prior.token.lastIndexOf("#"))
    if (reservedBy.get(call)?.token === prior.token) reservedBy.delete(call)
  }

  const reserve = async (directory: string, call: string): Promise<string> => {
    const token = `${call}#${++sequence}`
    for (;;) {
      const held = blockingReservation(reservations.get(directory), now(), token)
      if (!held) {
        displace(directory)
        reservations.set(directory, { token, until: now() + reserveMs })
        reservedBy.set(call, { directory, token })
        return token
      }
      if (held.child === undefined || !(await hasStarted(held.child))) {
        throw new Error(`subagent-worktree: ${writerRefusal(directory, held.child)}`)
      }
      if (reservations.get(directory) === held) {
        displace(directory)
        reservations.delete(directory)
      }
    }
  }

  /** The reservation call `call` took and still holds under its own token, if any. */
  const ownReservation = (call: string) => {
    const taken = reservedBy.get(call)
    const reservation = taken && reservations.get(taken.directory)
    return taken && reservation?.token === taken.token ? { directory: taken.directory, reservation } : undefined
  }
  /** Call `call` ended or was refused: its own reservation goes, and no other call's, even one with the same provider id. */
  const release = (call: string) => {
    const own = ownReservation(call)
    reservedBy.delete(call)
    if (own) reservations.delete(own.directory)
  }

  const begin = async (event: {
    tool: string
    sessionID: string
    agent: string
    messageID: string
    id: string
    input: unknown
  }) => {
    if (event.tool !== SUBAGENT_TOOL) return
    /** This exact call: provider call ids repeat across sessions and messages, so its notes and holds are keyed by all three. */
    const key = callIdentity({ session: event.sessionID, message: event.messageID, call: event.id })
    const input = readSubagentInput(event.input)
    if (!input) return
    event.input = withoutWorktree(event.input)
    if (input.sessionID !== undefined) {
      const child = input.sessionID
      // A released child may not run again; a release in progress is waited for (see `admitExecution`). The resume
      // stays registered as in flight until the host answers this call, so no release takes the writer meanwhile.
      const released = await admitExecution({ child, call: event.id, session: event.sessionID, message: event.messageID, kind: "resume" })
      if (released) {
        throw new Error(
          `subagent-worktree: not resuming ${child}: ${child} was released from ${released.directory}${released.to ? ` and the worktree handed to ${released.to}` : ""}, so it may not write again. Start a new subagent instead.`,
        )
      }
      const generation = await markResumed(input.sessionID)
      if (generation !== undefined) resumeGenerations.set(key, generation)
      const note = resumeWorktreeNote(input)
      if (note) notes.set(key, note)
      return revive(event, input.sessionID, input.prompt)
    }

    const parent = await getSession(event.sessionID)
    if (!parent) return
    const parentDir = parent.location.directory
    const agent = await getAgent(input.agent, parentDir)
    const start = typeof input.worktree === "string" ? await locate(parentDir, input.worktree) : undefined
    const isolation = decideIsolation({
      tool: event.tool,
      input,
      options,
      agent,
      callerPermissions: parent.permissions,
      callerIsChild: Boolean(parent.parentID),
      isGit: start ? start.lookup.ok : await git.isWorkTree(parentDir),
      gitUnsupported: await git.unsupported(),
      projectDir: parentDir,
      homeDir: homedir(),
    })
    const plan = planStart({
      input,
      isolation,
      parentDir,
      current: start?.current,
      ...(start ? { lookup: start.lookup } : {}),
      runnable: agent !== undefined && agent.mode !== "primary",
      trackedDirty: input.worktree === undefined && isolation.isolate ? await git.trackedDirty(parentDir) : false,
    })
    if (plan.kind === "refuse") throw new Error(`subagent-worktree: ${plan.reason}`)
    let hold: { directory: string; token: string; writer: boolean } | undefined
    if (plan.kind !== "isolate" && start?.lookup.ok && agent && agent.mode !== "primary") {
      const directory = start.lookup.worktree.directory
      const writer = !sessionIsReadOnly(agent.permissions, parent.permissions)
      // Reserve before any lookup so a concurrent spawn cannot read a snapshot that predates this one.
      if (writer) hold = { directory, token: await reserve(directory, key), writer }
      const guard = decideWriterGuard({
        writer,
        directory,
        caller: event.sessionID,
        sessions: await sessionsIn(parent.projectID, directory),
      })
      if (guard.kind === "refuse") throw new Error(`subagent-worktree: ${guard.reason}`)
      if (guard.warn) notes.set(key, guard.warn)
    }
    /**
     * After a wait (permission prompt), confirm this call still owns the worktree. Replaced by another
     * token: refuse. Expired and untaken: re-take the slot and look for a live writer again.
     */
    const fence = async () => {
      if (!hold) return
      const status = reservationStatus(reservations.get(hold.directory), now(), hold.token)
      if (status === "held") return
      if (status === "replaced") throw new Error(`subagent-worktree: ${hold.directory}: ${FENCED_REASON}`)
      // Drop an expired holder's reverse entry, then re-take the slot and restore this call's own, with no await between.
      displace(hold.directory)
      reservations.set(hold.directory, { token: hold.token, until: now() + reserveMs })
      reservedBy.set(key, { directory: hold.directory, token: hold.token })
      const fresh = decideWriterGuard({
        writer: hold.writer,
        directory: hold.directory,
        caller: event.sessionID,
        sessions: await sessionsIn(parent.projectID, hold.directory),
      })
      if (fresh.kind === "refuse") throw new Error(`subagent-worktree: ${fresh.reason}`)
      if (fresh.warn) notes.set(key, fresh.warn)
      const after = reservationStatus(reservations.get(hold.directory), now(), hold.token)
      if (after === "replaced") throw new Error(`subagent-worktree: ${hold.directory}: ${FENCED_REASON}`)
    }
    // A reader that joins the caller's worktree starts where the caller is, as the host would start it.
    if (plan.kind === "default" || (plan.kind === "join" && !hold?.writer)) {
      await fence()
      if (plan.kind === "default" && plan.note) notes.set(key, plan.note)
      return
    }
    if (!agent) return

    await assertSubagent(event, agent.id)
    if (plan.kind === "move" || plan.kind === "join") {
      await fence()
      let child: string | undefined
      // A writer joining the caller's own worktree stays in the caller's directory; a move goes to the worktree's root.
      const into = plan.kind === "join" ? parent.location.directory : plan.worktree.directory
      try {
        // Under the worktree's removal lock, so no removal takes the directory away between the move and the turn's
        // start, and so the handover to a writer (named in either way) is the locked one.
        await lifecycle.spawnInto(plan.worktree.directory, parent.location.directory, async () => {
          child = await createChild(event, input, agent, parent)
          const reserved = hold && reservations.get(hold.directory)
          if (reserved && hold && reserved.token === hold.token) reserved.child = child
          await ctx.session.move({ sessionID: child, directory: into } as never)
          if (hold?.writer) {
            const kept = await handOver(hold.directory, child, event.sessionID)
            if (kept) notes.set(key, [notes.get(key), kept].filter(Boolean).join("\n"))
          }
        })
        event.input = { ...(event.input as object), sessionID: child, prompt: plan.kind === "join" ? input.prompt : startPrompt(input.prompt, plan.worktree) }
      } catch (error) {
        if (child) await ctx.session.remove({ sessionID: child } as never).catch(() => {})
        throw new Error(`subagent-worktree: ${errorMessage(error)}`)
      }
      return
    }

    if (await git.isUnborn(plan.from)) {
      notes.set(key, UNBORN_NOTE)
      return
    }
    const worktree = await provision(parent, input.description || input.agent, plan.from, input.worktree !== undefined)
    let child: string | undefined
    try {
      child = await createChild(event, input, agent, parent)
      await ctx.session.move({ sessionID: child, directory: worktree.directory } as never)
      const mainAtCreation = await git.remoteTip(plan.from, "refs/remotes/origin/main")
      const lane: Lane = {
        child,
        parent: event.sessionID,
        projectID: parent.projectID,
        ...worktree,
        ...(mainAtCreation === undefined ? {} : { mainAtCreation }),
        ...(input.description ? { title: input.description } : {}),
        state: "active",
      }
      await save(lane)
      event.input = { ...(event.input as object), sessionID: child, prompt: rewritePrompt(input.prompt, lane, true) }
    } catch (error) {
      if (child) await ctx.session.remove({ sessionID: child } as never).catch(() => {})
      await removeWorktree(parent.projectID, worktree.directory, true).catch(() => {})
      throw new Error(`subagent-worktree: ${errorMessage(error)}`)
    }
  }

  /** A failed spawn releases its reservation; a finished one releases it in `after`. */
  const before: typeof begin = async (event) => {
    try {
      // A released writer's session may still exist (idle, archived or interrupted): it must never write again. This
      // fences host resumes too: a release in progress is waited for, and one that read the writer idle wins. A root
      // session has no parent to release it, so it needs no fence.
      const root = (await admissionState(event.sessionID)).root
      const released = root ? undefined : await admitExecution({ child: event.sessionID, call: event.id, session: event.sessionID, message: event.messageID, kind: "tool" })
      if (released) {
        throw new Error(
          `subagent-worktree: ${event.sessionID} was released from ${released.directory}${released.to ? ` and the worktree handed to ${released.to}` : ""}, so it may not run tools. Stop here; the parent session starts a new subagent instead.`,
        )
      }
      await begin(event)
    } catch (error) {
      const ref = { session: event.sessionID, message: event.messageID, call: event.id }
      release(callIdentity(ref))
      resumeGenerations.delete(callIdentity(ref))
      await forget(ref)
      throw error
    }
  }

  /**
   * Continuing a lane whose worktree was removed gives the child a fresh one. A retired lane's child
   * sits in its parent's checkout (it was moved home), so when a fresh worktree cannot be provided
   * the call is refused: the child must never fall back to running in that checkout.
   */
  const revive = async (
    event: { sessionID: string; agent: string; messageID: string; id: string; input: unknown },
    child: string,
    prompt: string,
  ) => {
    let lane = await load(child)
    if (lane?.state === "removing") {
      // A crash or a failed move left a removal half done: finish it under the lock, and revive only once the lane is retired.
      await lifecycle.resumeRemovals((candidate) => candidate.child === child)
      lane = await load(child)
      if (lane?.state === "removing") {
        throw new Error(
          `subagent-worktree: not resuming ${child}: an earlier removal of its worktree is not finished (${lane.removal?.pending?.length ? `sessions not moved yet: ${lane.removal.pending.join(", ")}` : "it could not be completed"}). Try again later or start a new subagent instead.`,
        )
      }
    }
    if (lane) {
      lane = (
        await repair(lane).catch((error: unknown) => {
          throw new Error(`subagent-worktree: not resuming ${child}: its worktree is gone and its lane was not repaired: ${errorMessage(error)}`)
        })
      ).lane
    }
    if (!lane || lane.state === "active") return
    const refuse: (why: string) => never = (why) => {
      throw new Error(`subagent-worktree: not resuming ${child}: its worktree was removed and ${why}. Start a new subagent instead.`)
    }
    if (lane.parent !== event.sessionID) refuse("it belongs to another session")
    const parent = await getSession(event.sessionID)
    const session = await getSession(child)
    if (!parent || !session) return refuse("its session could not be read")
    if (!(await git.isWorkTree(parent.location.directory))) return refuse("the calling checkout is not a git work tree")
    if (session.parentID !== event.sessionID) return refuse("it is not a child of this session")
    const agent = (event.input as { agent?: string }).agent ?? ""
    await assertSubagent(event, (await getAgent(agent, parent.location.directory))?.id ?? agent)
    const worktree = await provision(parent, lane.title ?? "task")
    try {
      await ctx.session.move({ sessionID: child, directory: worktree.directory } as never)
      // A revived lane is in a fresh worktree: it does not inherit a fence.
      const { fenced: _fenced, ...kept } = lane
      const next: Lane = { ...kept, ...worktree, state: "active" }
      if (!worktree.target) delete next.target
      await save(next)
      event.input = { ...(event.input as object), prompt: rewritePrompt(prompt, next, false) }
    } catch (error) {
      await moveHome(lane)
      await removeWorktree(parent.projectID, worktree.directory, true).catch(() => {})
      throw new Error(`subagent-worktree: ${errorMessage(error)}`)
    }
  }

  const moveHome = async (lane: Lane) => {
    const parent = await getSession(lane.parent)
    const directory = parent?.location.directory ?? lane.parentDir
    await ctx.session.move({ sessionID: lane.child, directory } as never)
  }

  /**
   * A resume of a child whose lane is active: the child must be in the lane's worktree. If it is elsewhere
   * (a failed move-back after a refused removal leaves it in the parent's checkout) it is restored, and when
   * that fails the call is refused, so the child never runs in the parent's checkout. Runs under the removal
   * lock, held in the git common dir `held`, on the lane as freshly loaded there. Returns false when the lane is no
   * longer active (its directory is gone and `repair` retired it): the resume then gets a fresh worktree.
   */
  const confirmLocation = async (stored: Lane, held: string): Promise<boolean> => {
    const child = stored.child
    const lane = (
      await repair(stored, held).catch((error: unknown) => {
        throw new Error(`subagent-worktree: not resuming ${child}: its worktree is gone and its lane was not repaired: ${errorMessage(error)}`)
      })
    ).lane
    if (lane.state !== "active") return false
    const refuse: (why: string) => never = (why) => {
      throw new Error(`subagent-worktree: not resuming ${child}: ${why}. Its worktree is ${lane.directory}; start a new subagent instead.`)
    }
    const session = await getSession(child)
    if (!session) return refuse("its session location could not be read")
    const here = await normalize(session.location.directory)
    const lanePath = await normalize(lane.directory)
    if (here !== lanePath && !here.startsWith(`${lanePath}/`)) {
      try {
        await ctx.session.move({ sessionID: child, directory: lane.directory } as never)
      } catch (error) {
        const why = `it is not in its worktree (it is in ${session.location.directory}) and moving it back failed: ${errorMessage(error)}`
        await save({ ...lane, fenced: { reason: why, at: now() } })
        return refuse(why)
      }
    }
    if (lane.fenced) {
      const { fenced: _cleared, ...unfenced } = lane
      await save(unfenced)
    }
    return true
  }

  /** A `subagent` call targeted this child: record it, so its lane is not removed from under a follow-up. */
  const markResumed = async (child: string): Promise<number | undefined> => {
    let lane = await load(child)
    // Every lock lives in the repository's git common dir, and taking one would create that directory again: a lane whose
    // repository is gone is dealt with before any lock, and the resume lock is never taken while it is gone.
    for (let attempt = 0; ; attempt++) {
      if (lane?.state !== "active" && lane?.state !== "removing") return
      const recorded = lane.repository?.commonDir
      if (recorded === undefined || (await exists(recorded))) break
      const refuse = (why: string): never => {
        throw new Error(`subagent-worktree: not resuming ${child}: its repository is gone (${recorded} no longer exists) and ${why}; nothing was retired. Start a new subagent instead.`)
      }
      if (lane.state === "removing") refuse("its unfinished removal cannot be completed")
      if (await exists(lane.directory)) refuse(`its worktree ${lane.directory} is still there`)
      // Retired in the registry alone; `revive` then gives the child a fresh worktree.
      if ((await retireOrphan(lane)) !== undefined) return
      // Declined: the record, its worktree or the repository changed since it was read. Look again, once.
      if (attempt > 0) refuse("its lane kept changing while it was being retired")
      lane = await load(child)
    }
    const active = lane
    // Waits for a removal already under way, and fences any that collected its facts before this. The location
    // check and the bookkeeping run inside that same lock, on the lane as the last removal left it.
    return lifecycle.noteResume(active.directory, active.parentDir, async (held) => {
      // Again under the lock every release of the worktree holds: a release that won the lock first wins.
      const released = parseRelease(await ctx.storage.get(releaseKey(child)))
      if (released) {
        throw new Error(`subagent-worktree: not resuming ${child}: ${child} was released from ${released.directory} while this call waited, so it may not write again. Start a new subagent instead.`)
      }
      const fresh = await load(child)
      // Retired or still `removing` while this call waited: `revive` finishes the removal and gives a fresh worktree; nothing is admitted here.
      if (fresh?.state !== "active" || !(await confirmLocation(fresh, held))) return false
      const confirmed = (await load(child)) ?? fresh
      await save({ ...confirmed, resumedAt: now(), quietSince: undefined })
      return true
    })
  }

  const retire = async (lane: Lane, state: "removed" | "merged" | "landed") => {
    const next: Lane = { ...lane, state }
    await save(next)
    return next
  }

  /**
   * A checkout of `lane`'s repository and its git common dir: the recorded parent checkout, else the one the parent
   * session now sits in, whichever matches the lane's repository first (`verifiedCommonDir`). With `held`, a checkout
   * also needs that git common dir: the one the lane lock is held in.
   */
  const verifiedCheckout = async (lane: Lane, held?: string): Promise<{ checkout: string; common: string } | { tried: string[] }> => {
    const tried = [lane.parentDir]
    const current = (await getSession(lane.parent))?.location.directory
    if (current !== undefined && current !== lane.parentDir) tried.push(current)
    const lock = held === undefined ? undefined : await normalize(held)
    for (const checkout of tried) {
      const common = await verifiedCommonDir(lane, checkout)
      if (common !== undefined && (lock === undefined || (await normalize(common)) === lock)) return { checkout, common }
    }
    return { tried }
  }

  /**
   * The lane's repository is gone, and every lock and claim with it (they live in its git common dir): retire the lane
   * in the registry alone, when the stored record is still this active lane, its worktree is still missing and its
   * recorded common dir is still gone (checked last, before the write). No lock is taken, since taking one would create
   * the gone directory again. Undefined when nothing was written.
   */
  const retireOrphan = async (lane: Lane): Promise<Lane | undefined> => {
    const stored = parseLane(await ctx.storage.get(laneStoreKey(lane)))
    if (stored?.state !== "active" || stored.child !== lane.child || stored.directory !== lane.directory) return undefined
    if (await exists(stored.directory)) return undefined
    const recorded = stored.repository?.commonDir
    // A common dir that is back (a transient miss) keeps the lane active.
    if (recorded === undefined || (await exists(recorded))) return undefined
    const next: Lane = { ...stored, state: "removed" }
    await ctx.storage.set(laneStoreKey(stored), next)
    return next
  }

  /**
   * Retire an active lane whose worktree is gone, moving its child to a checkout of the lane's own repository. Throws,
   * moving nothing, when no such checkout is found. Outside the lane lock (`locked` false) it takes that lock through
   * the verified checkout, reads the lane again and checks the worktree is still gone before it moves the child, and
   * the retirement and claim removal go through the verified common dir. Inside the resume lock (`held`, the git common
   * dir that lock is held in), a checkout is accepted only when its verified common dir is `held`, and the lane is saved
   * directly (the lock is not re-entered). `repositoryGone` is set when the repository itself was gone and the lane
   * retired in the registry alone.
   */
  const repair = async (lane: Lane, held?: string): Promise<{ lane: Lane; repositoryGone?: true }> => {
    if (lane.state !== "active" || (await exists(lane.directory))) return { lane }
    const recorded = lane.repository?.commonDir
    if (recorded !== undefined && !(await exists(recorded))) {
      const retired = await retireOrphan(lane)
      return retired === undefined ? { lane: (await load(lane.child)) ?? lane } : { lane: retired, repositoryGone: true }
    }
    if (held !== undefined) {
      const found = await verifiedCheckout(lane, held)
      if (!("checkout" in found)) {
        throw new Error(`no checkout of the repository of ${lane.directory} in ${held} was found (tried ${found.tried.join(", ")}); nothing was moved`)
      }
      const { checkout, common } = found
      commonDirs.set(checkout, common)
      // A worktree restored while the checkout was verified keeps its child and its lane.
      if (await exists(lane.directory)) return { lane }
      await ctx.session.move({ sessionID: lane.child, directory: checkout } as never)
      // The retired lane names the checkout its child now runs in; its claim is removed through that checkout.
      return { lane: await retire({ ...lane, parentDir: checkout }, "removed") }
    }
    const found = await verifiedCheckout(lane)
    if (!("checkout" in found)) {
      throw new Error(`no checkout of the repository of ${lane.directory} was found (tried ${found.tried.join(", ")}); nothing was moved`)
    }
    const { checkout, common } = found
    // The lock, the record and the claim all resolve the repository through the verified checkout.
    commonDirs.set(checkout, common)
    const retired = await lifecycle.updateLane({ ...lane, parentDir: checkout }, async (stored) => {
      if (stored.state !== "active" || (await exists(stored.directory))) return undefined
      // The checkout was verified before the lock wait: it must still be a checkout of the stored lane's repository, with the common dir this lock is held in.
      const current = await verifiedCommonDir(stored, checkout)
      if (current === undefined || (await normalize(current)) !== (await normalize(common))) {
        commonDirs.delete(checkout)
        throw new Error(`${checkout} is no longer a checkout of the repository of ${stored.directory}; nothing was moved`)
      }
      // A worktree restored while the checkout was verified keeps its child and its live lane: checked last, right before the move.
      if (await exists(stored.directory)) return undefined
      await ctx.session.move({ sessionID: stored.child, directory: checkout } as never)
      // The retired lane names the checkout its child now runs in.
      return { ...stored, parentDir: checkout, state: "removed" }
    })
    return { lane: retired ?? (await load(lane.child)) ?? lane }
  }

  const after = async (
    event: { tool: string; input: unknown; id?: string; sessionID?: string; messageID?: string } & (
      | { status: "completed"; result: Result }
      | { status: "error"; error: InstanceType<typeof ToolError> }
    ),
  ) => {
    // That exact call ended: its in-flight entries (its own, and the resume it carried) go first, for every tool.
    const ref = event.id !== undefined && event.sessionID !== undefined && event.messageID !== undefined ? { session: event.sessionID, message: event.messageID, call: event.id } : undefined
    if (ref) await forget(ref)
    if (event.tool !== SUBAGENT_TOOL) return
    // Without its full identity a call cannot be told from another with the same provider id: it touches no bookkeeping.
    const key = ref && callIdentity(ref)
    const reported = (event.status === "completed" ? event.result.metadata : event.error.metadata) as { status?: unknown } | undefined
    if (key !== undefined) {
      if (event.status === "completed" && reported?.status === "running") {
        // A background child keeps the worktree reserved until a later check sees it busy, or the hold expires.
        const started = (event.result.metadata as { sessionID?: unknown } | undefined)?.sessionID
        const own = ownReservation(key)
        if (own && typeof started === "string") own.reservation.child = started
        reservedBy.delete(key)
      } else release(key)
    }
    const skipped = key === undefined ? undefined : notes.get(key)
    const ownGeneration = key === undefined ? undefined : resumeGenerations.get(key)
    if (key !== undefined) {
      notes.delete(key)
      resumeGenerations.delete(key)
    }
    if (skipped) {
      if (event.status === "completed") event.result = { ...event.result, content: appendContent(event.result.content, skipped) }
      else {
        const previous = event.error
        event.error = new ToolError({
          message: `${previous.message}\n\n${skipped}`,
          ...(previous.error === undefined ? {} : { error: previous.error }),
          ...(previous.metadata === undefined ? {} : { metadata: previous.metadata }),
        })
      }
    }
    const metadata = event.status === "completed" ? (event.result.metadata ?? {}) : (event.error.metadata ?? {})
    const child =
      typeof metadata.sessionID === "string" ? metadata.sessionID : readSubagentInput(event.input)?.sessionID
    if (!child) return
    let lane = await load(child)
    if (lane?.state !== "active") return

    // A resume recorded after this point raced the removal and keeps the lane.
    const since = now()
    const resultStatus = event.status === "error" ? "error" : metadata.status === "running" ? "running" : "completed"
    const status = await git.status(lane.directory, lane.base)
    const childNow = await childState(ctx.session.get({ sessionID: child } as never), lookupMs, child)
    let removed = false
    if (shouldRemove(status, resultStatus, childNow)) {
      try {
        if (await lifecycle.removeForeground(lane, since, ownGeneration)) {
          // Retired inside the removal's critical section; the note below describes this removal.
          removed = true
          lane = { ...lane, state: "removed" }
        }
      } catch (error) {
        console.error(`subagent-worktree: could not remove the lane of ${child}:`, errorMessage(error))
      }
    }
    const note = annotation(lane, status, removed)
    const worktree = { branch: lane.branch, base: lane.base, directory: lane.directory, state: lane.state }
    if (event.status === "completed") {
      event.result = {
        ...event.result,
        content: appendContent(event.result.content, note),
        metadata: { ...metadata, worktree },
      }
    } else {
      const previous = event.error
      event.error = new ToolError({
        message: `${previous.message}\n\n${note}`,
        ...(previous.error === undefined ? {} : { error: previous.error }),
        metadata: { ...metadata, worktree },
      })
    }
  }

  const scan = async () => {
    const found: Lane[] = []
    let after: string | undefined
    do {
      const page = await ctx.storage.scan({ prefix: LANE_PREFIX, ...(after === undefined ? {} : { after }) } as never)
      for (const entry of page.entries) {
        const lane = parseLane(entry.value)
        if (lane) found.push(lane)
      }
      after = page.next
    } while (after !== undefined)
    return found
  }

  const alive = (sessionID: string) => liveness(ctx.session.get({ sessionID } as never), lookupMs)

  /** Every active lane in the caller's project, with git status and session liveness. Removes nothing. */
  const list = async (caller: string): Promise<Result> => {
    const session = await getSession(caller)
    const lanes = (await scan())
      .filter((lane) => lane.state === "active")
      .filter((lane) => (session ? lane.projectID === session.projectID : lane.parent === caller))
      .sort((a, b) => a.branch.localeCompare(b.branch))
    const repaired: string[] = []
    const repositoryGone: string[] = []
    const failed: string[] = []
    const checked = await Promise.all(
      lanes.map(async (lane) => {
        // One lane that cannot be repaired is reported; the listing goes on.
        const fixed = await repair(lane).catch((error: unknown) => {
          failed.push(`${lane.child}: ${errorMessage(error)}`)
          return undefined
        })
        if (fixed === undefined) return undefined
        if (fixed.repositoryGone) {
          repositoryGone.push(lane.child)
          return undefined
        }
        if (fixed.lane.state === "removed") {
          repaired.push(lane.child)
          return undefined
        }
        const [status, child, parent] = await Promise.all([
          git.status(lane.directory, lane.base),
          alive(lane.child),
          lane.parent === caller && session ? Promise.resolve("alive" as const) : alive(lane.parent),
        ])
        return { lane, status, child, parent }
      }),
    )
    const reports = checked.filter((report): report is LaneReport => report !== undefined)
    return {
      content:
        formatLaneList(reports, caller) +
        (repaired.length ? `\nMissing worktrees: moved child sessions back to their parent directory: ${repaired.join(", ")}.` : "") +
        (repositoryGone.length ? `\nThe repository is gone: retired the lanes of ${repositoryGone.join(", ")}; their child sessions were not moved.` : "") +
        (failed.length ? `\nNot repaired (nothing was moved): ${failed.join("; ")}.` : ""),
      metadata: {
        ok: true,
        repaired,
        repositoryGone,
        failed,
        lanes: reports.map(({ lane, status, child, parent }) => ({
          sessionID: lane.child,
          parent: lane.parent,
          branch: lane.branch,
          directory: lane.directory,
          ahead: status?.ahead,
          dirty: status?.dirty,
          child,
          parentSession: parent,
        })),
      },
    }
  }

  /** Uncommitted and untracked files where `target` is checked out; [] when it is not checked out. */
  const targetChanges = async (lane: Lane, target: string) => {
    const porcelain = await git.worktrees(lane.parentDir)
    const entries = porcelain === undefined ? undefined : parseWorktrees(porcelain)
    if (entries === undefined) return undefined
    const directory = worktreeForBranch(entries, target)
    return directory === undefined ? [] : git.localFiles(directory)
  }

  /** What `session.get` says about a writer: its state, owner and execution times. */
  const writerFacts = async (child: string) => {
    const lookup = Promise.resolve(ctx.session.get({ sessionID: child } as never)) as Promise<unknown>
    const state = await childState(lookup, lookupMs, child)
    const raw = (state === "unknown" ? undefined : await lookup.catch(() => undefined)) as
      | { parentID?: unknown; outcome?: unknown; location?: { directory?: unknown }; time?: Record<string, unknown> }
      | undefined
    const time = raw?.time ?? {}
    const busy = toMillis(time.busy)
    const idle = toMillis(time.idle)
    const updated = toMillis(time.updated)
    return {
      state,
      ...(typeof raw?.parentID === "string" ? { parentID: raw.parentID } : {}),
      ...(typeof raw?.outcome === "string" ? { outcome: raw.outcome } : {}),
      ...(typeof raw?.location?.directory === "string" ? { directory: raw.location.directory } : {}),
      ...(busy === undefined ? {} : { busy }),
      ...(idle === undefined ? {} : { idle }),
      ...(updated === undefined ? {} : { updated }),
    }
  }

  /** The sessions above `owner`, nearest first, as far as the host can read them (bounded). */
  const ancestorsOf = async (owner: string | undefined): Promise<string[]> => {
    const found: string[] = []
    let at = owner === undefined ? undefined : (await getSession(owner))?.parentID
    while (at !== undefined && found.length < 16 && !found.includes(at)) {
      found.push(at)
      at = (await getSession(at))?.parentID
    }
    return found
  }

  /** Everything `decideRelease` reads about writer `child` in `directory`, as the caller holds the worktree's lock. */
  const releaseFacts = async (
    child: string,
    lane: Lane | undefined,
    caller: string,
    directory: string,
    checkout: string,
    mode: "manual" | "spawn",
    interrupted = false,
  ): Promise<ReleaseFacts> => {
    const facts = await writerFacts(child)
    // Read after the marker: an admission registered before it shows here, and one after it waits on the marker.
    const inFlight = await undrained(child)
    const owner = facts.parentID ?? lane?.parent
    const common = await commonDirOf(checkout)
    const holds = common === undefined ? "the git common directory cannot be found, so running work cannot be ruled out" : holdsState(common, directory, now())
    const porcelain = await git.porcelain(directory)
    const tree = porcelain === undefined ? undefined : { dirty: porcelain !== "", unpushed: await git.unpushed(directory) }
    const { state, busy, idle, updated, outcome } = facts
    return {
      caller,
      child: { state, ...(owner === undefined ? {} : { owner }), ...(busy === undefined ? {} : { busy }), ...(idle === undefined ? {} : { idle }), ...(updated === undefined ? {} : { updated }), ...(outcome === undefined ? {} : { outcome }) },
      ancestors: await ancestorsOf(owner),
      now: now(),
      idleMs: options.releaseIdleMs,
      mode,
      ...(interrupted ? { interrupted } : {}),
      holds,
      tree,
      ...(inFlight.length > 0 ? { inFlight } : {}),
    }
  }

  /**
   * `method: "release"`: hand the worktree of a stopped writer `child` to the next writer (see `release.ts`).
   * Runs under the worktree's lock, like a spawn into it, so the record and a handover never interleave.
   * A writer that shows no activity for `releaseIdleMs` is interrupted first, and released only when the host then
   * reports it stopped. The worktree stays; the plugin refuses every later tool call and resume of the child.
   */
  /**
   * `method: "release"` with `forceClearMarker`: an operator's recovery from a release or a call whose process died and
   * left its fence entry, which never expires. Clears the release marker of `child` and its in-flight entries, all or
   * none: refused while any holder may still act (alive, or on another machine). Host idle state does not count: a
   * call the host interrupted may still write while its process lives. Only the writer's parent or one of its
   * ancestors may ask. It releases nothing.
   */
  const forceClearFence = async (child: string, tool: { sessionID: string; agent: string; messageID: string; id: string }): Promise<Result> => {
    const refuse = (why: string): Result => ({ content: `${MERGE_TOOL}: fence of ${child} not cleared: ${why}`, metadata: { ok: false, reason: why } })
    const lane = await load(child)
    await ctx.permission.assert({
      sessionID: tool.sessionID,
      agent: tool.agent,
      action: MERGE_TOOL,
      resources: [lane?.branch ?? child],
      source: { type: "tool", messageID: tool.messageID, id: tool.id },
    } as never)
    const facts = await writerFacts(child)
    const owner = facts.parentID ?? lane?.parent
    const lineage = owner === undefined ? [] : [owner, ...(await ancestorsOf(owner))]
    if (!lineage.includes(tool.sessionID)) return refuse("only the session that spawned the writer, or one of its parent sessions, can clear its fence")
    const clear = async (): Promise<Result> => {
      const entries: (FenceEntry & { value: unknown })[] = []
      const marker = await ctx.storage.get(releasingKey(child))
      if (marker !== undefined && marker !== null) {
        const token = parseReleasing(marker)?.token
        const liveness = await livenessOf(marker, () => token !== undefined && releasing.get(child)?.token === token)
        entries.push({ key: releasingKey(child), what: `the release marker of ${child}`, liveness, value: marker })
      }
      let after: string | undefined
      do {
        const page = await ctx.storage.scan({ prefix: inFlightPrefix(child), ...(after === undefined ? {} : { after }) } as never)
        for (const { key, value } of page.entries as { key: string; value: unknown }[]) {
          const entry = parseInFlight(value)
          const what = entry === undefined ? `the unreadable in-flight entry ${key}` : `the in-flight ${entry.kind} call ${entry.call}`
          // The holder's liveness alone decides: an idle host session never proves a call stopped.
          const liveness = await livenessOf(value, () => heldKeys.has(key))
          entries.push({ key, what, liveness, value })
        }
        after = page.next
      } while (after !== undefined)
      if (entries.length === 0) return { content: `${MERGE_TOOL}: ${child} has no release marker and no call in flight; nothing to clear.`, metadata: { ok: true, cleared: [] } }
      const decision = decideForceClear(entries)
      if ("refuse" in decision) return refuse(decision.refuse)
      const cleared: string[] = []
      for (const entry of entries) {
        // Under the worktree's lock no release writes a marker; an in-flight key belongs to one call only.
        if (JSON.stringify(await ctx.storage.get(entry.key)) !== JSON.stringify(entry.value)) continue
        await ctx.storage.remove(entry.key)
        cleared.push(entry.what)
      }
      return {
        content: `${MERGE_TOOL}: cleared ${cleared.length ? cleared.join("; ") : "nothing (the entries changed meanwhile)"}. ${child} is not released; release it as usual.`,
        metadata: { ok: true, cleared },
      }
    }
    const caller = await getSession(tool.sessionID)
    const where = lane?.state === "active" ? lane.directory : facts.directory
    const found = caller === undefined || where === undefined ? undefined : await locate(caller.location.directory, where)
    // Under the lock every release of the worktree holds, so no live release starts while the marker is read and removed.
    if (caller !== undefined && found?.lookup.ok) return lifecycle.spawnInto(found.lookup.worktree.directory, caller.location.directory, clear)
    return clear()
  }

  const releaseWriter = async (child: string, reason: string, tool: { sessionID: string; agent: string; messageID: string; id: string }): Promise<Result> => {
    const refuse = (why: string): Result => ({ content: `${MERGE_TOOL}: not released: ${why}`, metadata: { ok: false, reason: why } })
    const lane = await load(child)
    await ctx.permission.assert({
      sessionID: tool.sessionID,
      agent: tool.agent,
      action: MERGE_TOOL,
      resources: [lane?.branch ?? child],
      source: { type: "tool", messageID: tool.messageID, id: tool.id },
    } as never)
    if (parseRelease(await ctx.storage.get(releaseKey(child)))) return refuse(`${child} is already released`)
    const caller = await getSession(tool.sessionID)
    if (!caller) return refuse("cannot read the calling session")
    const where = lane?.state === "active" ? lane.directory : (await writerFacts(child)).directory
    if (where === undefined) return refuse(`cannot find the worktree of ${child}`)
    const found = await locate(caller.location.directory, where)
    if (!found.lookup.ok) return refuse(found.lookup.reason)
    const directory = found.lookup.worktree.directory
    const checkout = caller.location.directory
    return lifecycle.spawnInto(directory, checkout, async () => {
      // Read again under the lock: a release queued behind another must not overwrite its record.
      if (parseRelease(await ctx.storage.get(releaseKey(child)))) return refuse(`${child} is already released`)
      return fencedRelease(child, refuse, async (commit) => {
        const facts = await releaseFacts(child, lane, tool.sessionID, directory, checkout, "manual")
        let decision = decideRelease(facts)
        if (!decision.release && decision.interrupt) {
          await Promise.resolve(ctx.session.interrupt({ sessionID: child } as never)).catch(() => undefined)
          decision = decideRelease(await releaseFacts(child, lane, tool.sessionID, directory, checkout, "manual", true))
        }
        if (!decision.release) return refuse(decision.reason)
        const head = await git.head(directory)
        if (head === undefined) return refuse(`cannot read HEAD in ${directory}`)
        const record: Release = { child, directory, by: tool.sessionID, at: now(), head, reason }
        const declined = await commit(record)
        if (declined !== undefined) return refuse(declined)
        return {
          content: `${MERGE_TOOL}: released ${child} from ${directory} at ${head.slice(0, 12)} (${decision.why}). Spawn the next writer with worktree "${directory}"${lane?.state === "active" ? `; it takes over the lane on ${lane.branch}` : ""}.`,
          metadata: { ok: true, release: record },
        }
      })
    })
  }

  const merge = async (
    input: MergeInput,
    tool: { sessionID: string; agent: string; messageID: string; id: string; signal?: AbortSignal },
  ): Promise<Result> => {
    // `signal` is undefined on hosts older than OpenCode 2.3.
    const stopped = (): boolean => tool.signal?.aborted === true
    if (stopped()) {
      return { content: `${MERGE_TOOL}: stopped before it started; nothing was merged.`, metadata: { ok: false, stopped: true } }
    }
    if (input.method === "list") {
      await ctx.permission.assert({
        sessionID: tool.sessionID,
        agent: tool.agent,
        action: MERGE_TOOL,
        resources: ["list"],
        source: { type: "tool", messageID: tool.messageID, id: tool.id },
      } as never)
      await lifecycle.resumeRemovals()
      return list(tool.sessionID)
    }
    if (!input.sessionID) {
      return { content: `${MERGE_TOOL}: sessionID is required for method "${input.method}"`, metadata: { ok: false } }
    }
    if (input.method === "release") {
      if (input.forceClearMarker === true) return forceClearFence(input.sessionID, tool)
      return releaseWriter(input.sessionID, input.reason?.trim() || "released by its parent", tool)
    }
    let lane = await load(input.sessionID)
    if (input.method === "unfence") {
      await ctx.permission.assert({
        sessionID: tool.sessionID,
        agent: tool.agent,
        action: MERGE_TOOL,
        resources: [lane?.branch ?? input.sessionID],
        source: { type: "tool", messageID: tool.messageID, id: tool.id },
      } as never)
      if (!lane || lane.parent !== tool.sessionID) return { content: `${MERGE_TOOL}: no lane of yours for session ${input.sessionID}`, metadata: { ok: false } }
      const done = await lifecycle.unfence(lane.child)
      return done.ok
        ? { content: `${MERGE_TOOL}: unfenced ${done.lane.branch}; ${input.sessionID} may be resumed.`, metadata: { ok: true, lane: done.lane } }
        : { content: `${MERGE_TOOL}: not unfenced: ${done.reason}`, metadata: { ok: false, reason: done.reason } }
    }
    if (input.method === "keep") {
      await ctx.permission.assert({
        sessionID: tool.sessionID,
        agent: tool.agent,
        action: MERGE_TOOL,
        resources: [lane?.branch ?? input.sessionID],
        source: { type: "tool", messageID: tool.messageID, id: tool.id },
      } as never)
      if (!lane || lane.state !== "active" || lane.parent !== tool.sessionID) {
        return { content: `${MERGE_TOOL}: no active lane of yours for session ${input.sessionID}`, metadata: { ok: false } }
      }
      const kept = await lifecycle.keep(lane.child, input.reason?.trim() || "kept on purpose")
      return {
        content: `${MERGE_TOOL}: keeping ${lane.branch} (${kept?.kept?.reason ?? "kept on purpose"}); no more nudges until it changes.`,
        metadata: { ok: kept !== undefined, lane: kept },
      }
    }
    await ctx.permission.assert({
      sessionID: tool.sessionID,
      agent: tool.agent,
      action: MERGE_TOOL,
      resources: [lane?.branch ?? input.sessionID],
      source: { type: "tool", messageID: tool.messageID, id: tool.id },
    } as never)
    // The fence of a removal after the merge: taken before the first repair or status read, so a resume during any of them keeps the lane.
    const since = now()
    if (lane) {
      const repaired = await repair(lane).catch((error: unknown) => errorMessage(error))
      if (typeof repaired === "string") {
        const reason = `its worktree is gone and its lane was not repaired: ${repaired}`
        return { content: `${MERGE_TOOL}: ${reason}`, metadata: { ok: false, reason } }
      }
      lane = repaired.lane
    }
    const status = lane && lane.state === "active" ? await git.status(lane.directory, lane.base) : undefined
    if (input.method === "none") {
      if (!lane) return { content: `${MERGE_TOOL}: no worktree lane for session ${input.sessionID}`, metadata: { ok: false } }
      return { content: annotation(lane, status, false), metadata: { ok: true, lane } }
    }
    const target = input.target ?? lane?.target
    // Before any git call that takes the target: a name that starts with "-" would be read as an option (CWE-88).
    if (target !== undefined && lane && !(await git.isBranchName(lane.directory, target))) {
      const reason = `${JSON.stringify(target)} is not a valid branch name`
      return { content: `${MERGE_TOOL}: not merged: ${reason}`, metadata: { ok: false, reason } }
    }    const ready = lane?.state === "active" && lane.parent === tool.sessionID && target && status && status.ahead > 0
    const files =
      ready && lane && !status.dirty
        ? { laneFiles: await git.changedFiles(lane.directory, target), localFiles: await targetChanges(lane, target) }
        : {}
    const decision = decideMerge({
      lane,
      caller: tool.sessionID,
      status,
      ...(input.target ? { target: input.target } : {}),
      ...files,
    })
    if (decision.refuse || !lane) {
      const reason = decision.refuse ? decision.reason : "no lane"
      return { content: `${MERGE_TOOL}: not merged: ${reason}`, metadata: { ok: false, reason } }
    }
    const argv = mergeArgs(lane.directory, decision.target)
    // Last stop point. From the session move through `wt merge` and the lane retirement the
    // call runs to its end: `wt merge` (with --no-hooks, so no project hooks run) merges, and the
    // lane retirement removes the checkout; killing it midway could leave a half-landed merge. The stop waits.
    if (stopped()) {
      return { content: `${MERGE_TOOL}: stopped before the merge; nothing was merged.`, metadata: { ok: false, stopped: true } }
    }
    // `wt merge --no-remove` keeps the checkout: the child stays where it is, and the removal below decides.
    const result = await git.run(argv)
    const output = tail(`${result.stdout}\n${result.stderr}`)
    // A process `wt merge` started kept its output open: its exit code stands, but an exit 0 counts as
    // merged only once the checkout is still on the lane branch and the target contains that branch's
    // tip, read after the merge (wt may have rebased it).
    const exitCode = result.incomplete?.exitCode ?? result.code
    if (exitCode === 0 && result.incomplete) {
      const checkedOut = await git.headRef(lane.directory)
      const source = branchRef(lane.branch)
      const tip = source === undefined ? undefined : await git.branchTip(lane.directory, source)
      const ref = branchRef(decision.target)
      const problem =
        source === undefined || checkedOut !== source
          ? `source mismatch: the checkout is on ${checkedOut?.replace(/^refs\/heads\//, "") ?? "a detached HEAD"}, not ${lane.branch}`
          : tip === undefined || ref === undefined || !(await git.branchContains(lane.directory, tip, ref))
            ? `${decision.target} was not seen to contain the tip of ${lane.branch}${tip ? ` (${tip})` : ""}`
            : undefined
      if (problem !== undefined) {
        return {
          content: [
            `${MERGE_TOOL}: merge unverified: wt merge exited 0, but a process it started kept its output open, and ${problem}. The worktree is kept at ${lane.directory}.`,
            `Check ${decision.target} (git -C ${lane.directory} log ${decision.target}) before you call ${MERGE_TOOL} again.`,
            `$ ${argv.join(" ")}`,
            output,
          ]
            .filter(Boolean)
            .join("\n"),
          metadata: { ok: false, unverified: true, code: exitCode, reason: problem },
        }
      }
    }
    if (exitCode !== 0) {
      const conflict = isConflict(output)
      const what = result.code === 127 ? "wt is not installed" : conflict ? "merge conflict" : `wt merge exited ${exitCode}`
      return {
        content: [
          `${MERGE_TOOL}: not merged (${what}). The worktree is kept at ${lane.directory} on branch ${lane.branch}.`,
          conflict ? `Resolve the conflict there (git -C ${lane.directory} status), commit, and call ${MERGE_TOOL} again.` : "",
          `$ ${argv.join(" ")}`,
          output,
        ]
          .filter(Boolean)
          .join("\n"),
        metadata: { ok: false, conflict, code: exitCode },
      }
    }
    const summary = `${MERGE_TOOL}: merged ${lane.branch} into ${decision.target} (${status?.ahead ?? 0} commits, --no-squash --no-ff).\n$ ${argv.join(" ")}\n${output}`
    // The checkout goes through the one removal path: a running child, a dirty tree or unproven HEAD keeps it.
    const finalized = await lifecycle.removeAfterMerge(lane, decision.target, since).catch((error): { removed: false; reason: string } => ({
      removed: false,
      reason: errorMessage(error),
    }))
    if (finalized.removed) return { content: summary, metadata: { ok: true, lane: (await load(lane.child)) ?? { ...lane, state: "merged" }, removed: true } }
    const why = `It was not removed: ${finalized.reason}. The lane stays and finishes when its child has ended and the tree is clean.`
    return {
      content: `${summary}\nThe merge is done, but the worktree stays at ${lane.directory} (branch ${lane.branch}). ${why}`,
      metadata: { ok: true, lane: (await load(lane.child)) ?? lane, removed: false },
    }
  }

  const lifecycle = createLifecycle({
    ctx,
    options,
    git,
    now,
    exists,
    lookupMs,
    load,
    save,
    scan,
    getSession,
    moveHome,
    removeWorktree,
    ...(debounceMs === undefined ? {} : { debounceMs }),
    commonDir: commonDirOf,
    ...(lock === undefined ? {} : { lock }),
    ensureClaim: async (lane) => {
      try {
        await syncClaim(lane)
      } catch (error) {
        console.error("subagent-worktree: lane claim failed", error)
      }
    },
  })

  return { before, after, merge, load, lifecycle }
}

export function createPlugin(overrides: Overrides = {}) {
  return Plugin.define({
    id: "srobroek.subagent-worktree",
    async setup(ctx) {
      const options = readOptions(ctx.options)
      const git = createGit(overrides.run ?? spawnRunner)
      const lanes = createLanes(ctx, options, git, overrides.suffix ?? randomSuffix, overrides.lookupMs, overrides.directoryExists, overrides.now, overrides.reserveMs, overrides.debounceMs, overrides.commonDir, overrides.lock, overrides.admitWaitMs, overrides.pidAlive, overrides.processStarted)
      overrides.lifecycle?.(lanes.lifecycle)
      const registrations: { dispose: () => Promise<void> }[] = []
      const cleanup = async () => {
        for (const registration of registrations.reverse()) await registration.dispose()
      }
      try {
        registrations.push(await ctx.tool.hook("execute.before", lanes.before))
        registrations.push(await ctx.tool.hook("execute.after", lanes.after as never))
        registrations.push(await ctx.tool.hook("execute.after", lanes.lifecycle.onLanding as never))
        registrations.push({ dispose: lanes.lifecycle.dispose })
        await lanes.lifecycle.start()
        registrations.push(
          await ctx.tool.transform((editor) => {
            editor.add({
              name: MERGE_TOOL,
              description: MERGE_DESCRIPTION,
              input: MERGE_INPUT,
              execute: async (raw, tool) => lanes.merge(raw as MergeInput, tool),
            })
            editor.add({
              name: SWEEP_TOOL,
              description: SWEEP_DESCRIPTION,
              input: SWEEP_INPUT,
              execute: async (raw, tool) => {
                const mode = (raw as { mode?: string }).mode === "prune" ? "prune" : "report"
                await ctx.permission.assert({
                  sessionID: tool.sessionID,
                  agent: tool.agent,
                  action: SWEEP_TOOL,
                  resources: [mode],
                  source: { type: "tool", messageID: tool.messageID, id: tool.id },
                } as never)
                const { plan, text } = await lanes.lifecycle.sweep(mode)
                return { content: text, metadata: { ok: true, mode, plan } }
              },
            })
          }),
        )
        registrations.push(
          await ctx.tool.transform((editor) => {
            editor.update(SUBAGENT_TOOL, (tool) => {
              const input = withOptionalString(tool.input, WORKTREE_PARAM, WORKTREE_PARAM_DESCRIPTION)
              const schema = toJsonSchema(input)
              if (schema) schema.properties[WORKTREE_PARAM] = { anyOf: [{ type: "string" }, { const: false }], description: WORKTREE_PARAM_DESCRIPTION }
              if (input !== undefined) tool.input = (schema ?? input) as typeof tool.input
            })
          }),
        )
      } catch (error) {
        await cleanup()
        throw error
      }
      return cleanup
    },
  })
}

export default createPlugin()
