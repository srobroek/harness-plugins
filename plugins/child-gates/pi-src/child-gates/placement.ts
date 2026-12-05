/**
 * Where a launch's children run, and with which runner, worked out from the launch tool call the way pi-subagents
 * 0.90.0 works it out:
 *
 * - `subagent`: the call's own `machine` (per task or step, then the launch's `options.machine`), else the agent's
 *   `machine` after `subagents.agentOverrides` from the user and then the project settings.
 * - `subagent_launch`, which a workflow calls for each child (from `runs.run`, `runs.all` and dynamic fanout alike):
 *   the call does not carry the step's `machine`. pi-subagents sets `cwd` for every fresh local child and leaves it
 *   out for a placed one, so a fresh child without `cwd` is placed on a machine child-gates cannot see.
 *
 * The agent's definition is found by scanning the directories pi-subagents reads (docs/agents.md, "Where agents
 * live"): builtin, installed packages, user and project. Its frontmatter gives `machine`, `runner` and `tools`.
 *
 * It never assumes a launch is local. A field it does not know, a definition it cannot find, two definitions of the
 * same priority that disagree, a provider override that sets a machine or tools, or an answer that depends on project
 * trust each make the placement ambiguous, and child-gates refuses.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"

/** The pi-subagents release whose launch shapes this module follows; placement.test.ts pins every set below to it. */
export const PI_SUBAGENTS_VERSION = "0.90.0"

/** Top-level fields of the `subagent` tool: the model schema, plus `tasks` and `chain` when workflow scripts are off. */
export const SUBAGENT_FIELDS: readonly string[] = ["agent", "task", "tasks", "chain", "workflow", "args", "async", "model", "cwd", "worktree", "output", "action", "id", "message", "options", "label"]

/** Fields of `subagent` `options` (`SUBAGENT_OPTION_KEYS`), plus `script`, which carries a workflow script's source. */
export const SUBAGENT_OPTION_FIELDS: readonly string[] = [
	"extensionBindings", "capabilities", "search", "name", "dir", "handoffPath", "repo", "planId", "laneId", "merge", "supersession", "index",
	"childId", "drain", "toolCallId", "view", "lines", "topic", "mode", "steeringRecovery", "additional", "scope", "target", "focus", "thinking",
	"at", "every", "sessionOnly", "quiet", "on", "timezone", "overlap", "catchUp", "missionId", "mission", "missionUpdate", "missionStatus",
	"missionScope", "runMode", "runStatus", "summary", "config", "reuseFrom", "globalConcurrencyLimit", "maxSubagentSpawnsPerRun", "preflight",
	"chatProgress", "baseRef", "lane", "context", "timeoutMs", "checkpointBeforeDeadlineMs", "toolTimeoutMs", "toolBudget", "usageBudget",
	"agentScope", "machine", "requireLauncher", "artifacts", "includeProgress", "share", "sessionDir", "control", "outputMode", "maxOutput",
	"skill", "fast", "outputSchema", "agentContract", "acceptance", "gate", "script",
]

/** Fields of a parallel task, and of a chain step. A task may carry its own `machine` on the flat (RPC) shape. */
export const TASK_FIELDS: readonly string[] = ["agent", "task", "cwd", "model", "machine"]
export const CHAIN_STEP_FIELDS: readonly string[] = ["agent", "task", "as", "cwd", "model", "machine", "parallel"]

/** Fields of the `subagent_launch` tool. */
export const LAUNCH_TOOL_FIELDS: readonly string[] = ["workflowRunId", "key", "agent", "task", "cwd", "model", "async", "worktree", "resume", "commands", "output"]

/** Every `subagent` management action (`SUBAGENT_ACTIONS`). */
export const SUBAGENT_ACTIONS: readonly string[] = [
	"list", "get", "models", "children.list", "guide", "validate", "create", "update", "delete", "eject", "disable", "enable", "reset",
	"mission.create", "mission.list", "mission.show", "mission.update", "mission.resolve-decision", "mission.attach-run", "mission.close",
	"worktree.discard", "worktree.cleanup", "lane.status", "lane.recordMerge", "lane.recordSupersession", "refine", "refine.show",
	"refine.rollback", "inspector.open", "inspector.command", "inspector.status", "inspector.close", "project.open", "project.status",
	"project.close", "status", "debug.run", "grant-spawn-budget", "interrupt", "resume", "steer", "stop", "command.status", "command.yield",
	"command.cancel", "dismiss", "doctor", "watchdog.status", "watchdog.check", "watchdog.configure", "watchdog.recommend-model",
	"schedule.create", "schedule.list", "schedule.show", "schedule.history", "schedule.pause", "schedule.resume", "schedule.run",
	"schedule.run-due", "schedule.delete",
]

/** The tools whose presence makes an agent a delegator: it would start children of its own. */
export const DELEGATION_TOOLS: readonly string[] = ["subagent", "subagents_enable"]

/** The refusal for a resume this registration did not admit: its saved snapshot may lack the current gates. */
export const RESUME_FOREIGN = "this run was started before the current safety gates were registered; launch it again instead of resuming"

/** The refusal for a resume child-gates cannot tie to one run id. */
export const RESUME_UNVERIFIED =
	"a resumed run starts with the gate snapshot it saved at launch, and this resume does not name one full run id child-gates admitted, so it could lack the current gates. Resume by the run's full id, or launch it again"

/** The refusal for a schedule of a workflow script. */
export const SCHEDULED_WORKFLOW =
	"a scheduled workflow script starts its children on a tick, with no tool call child-gates can check them by. Schedule a single agent, tasks or a chain instead"

/** One child of a launch: its agent, the machine the call names, and the cwd it gives. `local` marks a workflow child known to run here. */
export type LaunchSpec = { agent?: string; machine?: string; cwd?: string; local?: true }

/**
 * A parsed launch. `starts` marks a call whose result names the run it started (`details.runId ?? details.asyncId`).
 * `resumeOf` is the run id a resume names; child-gates admits it only when this registration admitted that run.
 */
export type ParsedLaunch = { ok: true; specs: LaunchSpec[]; starts?: true; resumeOf?: string } | { ok: false; reason: string }

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value)
const text = (value: unknown): string | undefined => (typeof value === "string" && value.trim() ? value.trim() : undefined)
/** Some models fill every unset field with the string "null"; pi-subagents drops those (`isUnsetPlaceholder`), so child-gates does too. */
const present = (record: Record<string, unknown>) => Object.fromEntries(Object.entries(record).filter(([, value]) => value !== "null"))

/**
 * The fields whose value decides where a child runs. pi-subagents coerces some of them (TypeBox `Value.Convert`: a
 * number or boolean `machine` becomes a string, `"true"` becomes true). child-gates does not repeat that coercion:
 * a value that is not already its canonical type is refused, so the gate and the executor can never read it apart.
 */
function nonCanonical(where: string, record: Record<string, unknown>): string | undefined {
	for (const key of ["machine", "agent", "cwd", "agentScope"]) {
		const value = record[key]
		if (value !== undefined && typeof value !== "string") return `${where} field '${key}' is not a string, and pi-subagents would coerce it`
	}
	for (const key of ["async"]) {
		const value = record[key]
		if (value !== undefined && typeof value !== "boolean") return `${where} field '${key}' is not a boolean, and pi-subagents would coerce it`
	}
	// `workflow` is true, a script path or a named resource. pi-subagents coerces the string "true" to true, so that
	// form is refused; anything else that is not a non-empty string is not a workflow pi-subagents would run.
	const workflow = record.workflow
	if (workflow === "true") return `${where} field 'workflow' is the string "true", which pi-subagents would coerce to true`
	if (workflow !== undefined && workflow !== true && workflow !== false && (typeof workflow !== "string" || !workflow.trim())) {
		return `${where} field 'workflow' is not true, a script path or a workflow name`
	}
	return undefined
}

function unknownField(where: string, record: Record<string, unknown>, known: readonly string[]): string | undefined {
	const field = Object.keys(record).find((key) => !known.includes(key))
	return field === undefined ? undefined : `child-gates does not recognise ${where} field '${field}' (it follows pi-subagents ${PI_SUBAGENTS_VERSION}), so it cannot tell where the child runs`
}

/** The children a launch tool call starts, each with the machine the call itself names, or why child-gates cannot tell. */
export function parseLaunch(toolName: string, input: unknown): ParsedLaunch {
	if (!isObject(input)) return { ok: false, reason: "the launch has no arguments child-gates can read" }
	if (toolName === "subagent_launch") {
		const call = present(input)
		const unknown = unknownField("subagent_launch", call, LAUNCH_TOOL_FIELDS) ?? nonCanonical("subagent_launch", call)
		if (unknown) return { ok: false, reason: unknown }
		// A resumed workflow child starts with its saved snapshot; only a run this registration admitted has the current one.
		if (call.resume !== undefined) {
			const id = text(call.resume)
			return id === undefined ? { ok: false, reason: RESUME_UNVERIFIED } : { ok: true, specs: [], starts: true, resumeOf: id }
		}
		const cwd = text(call.cwd)
		// A fresh local workflow child always gets a cwd; one without is placed on a machine, which runs it with the
		// pi-safety installed there.
		if (cwd === undefined) return { ok: true, specs: [], starts: true }
		return { ok: true, specs: [{ ...(text(call.agent) ? { agent: text(call.agent) } : {}), cwd, local: true }], starts: true }
	}
	// pi-subagents' flattenSubagentToolOptions drops "null" everywhere and a top-level workflow of "false".
	const top = Object.fromEntries(Object.entries(present(input)).filter(([key, value]) => !(key === "workflow" && value === "false")))
	const unknownTop = unknownField("subagent", top, SUBAGENT_FIELDS) ?? nonCanonical("subagent", top)
	if (unknownTop) return { ok: false, reason: unknownTop }
	if (top.options !== undefined && !isObject(top.options)) return { ok: false, reason: "the launch's options are not an object" }
	const options = present(isObject(top.options) ? top.options : {})
	const unknownOption = unknownField("subagent options", options, SUBAGENT_OPTION_FIELDS) ?? nonCanonical("subagent options", options)
	if (unknownOption) return { ok: false, reason: unknownOption }
	for (const key of Object.keys(options)) {
		if (top[key] !== undefined && JSON.stringify(top[key]) !== JSON.stringify(options[key])) {
			return { ok: false, reason: `the launch gives '${key}' both at the top level and in options` }
		}
	}
	const params = { ...top, ...options }
	const launchMachine = text(params.machine)
	const launchCwd = text(params.cwd)
	const action = text(params.action)
	const isWorkflow = params.workflow === true || typeof params.workflow === "string" || params.script !== undefined
	if (action !== undefined) {
		if (!SUBAGENT_ACTIONS.includes(action)) return { ok: false, reason: `child-gates does not recognise subagent action '${action}'` }
		// A resume starts with the run's saved snapshot. pi-subagents finds the run by `id` (a full id or a prefix) or by
		// `dir`; child-gates admits only a full id it recorded, and refuses a directory or appended steps it cannot check.
		if (action === "resume") {
			const id = text(params.id)
			if (id === undefined || params.dir !== undefined || params.chain !== undefined || params.tasks !== undefined) return { ok: false, reason: RESUME_UNVERIFIED }
			return { ok: true, specs: [], starts: true, resumeOf: id }
		}
		if (action !== "schedule.create") return { ok: true, specs: [] }
		// A scheduled workflow script's children start on a tick, with no tool call to check them by.
		if (isWorkflow) return { ok: false, reason: SCHEDULED_WORKFLOW }
	}
	// A workflow script's children each come through subagent_launch.
	if (isWorkflow) return { ok: true, specs: [], starts: true }
	const spec = (step: Record<string, unknown>): LaunchSpec => {
		const agent = text(step.agent)
		const machine = text(step.machine) ?? launchMachine
		const cwd = text(step.cwd) ?? launchCwd
		return { ...(agent ? { agent } : {}), ...(machine ? { machine } : {}), ...(cwd ? { cwd } : {}) }
	}
	const specs: LaunchSpec[] = []
	for (const [field, list] of [
		["tasks", params.tasks],
		["chain", params.chain],
	] as const) {
		if (list === undefined) continue
		if (!Array.isArray(list)) return { ok: false, reason: `the launch's ${field} is not a list` }
		for (const raw of list) {
			if (!isObject(raw)) return { ok: false, reason: `an entry of the launch's ${field} is not an object` }
			const step = present(raw)
			const where = field === "tasks" ? "task" : "chain step"
			const unknown = unknownField(where, step, field === "tasks" ? TASK_FIELDS : CHAIN_STEP_FIELDS) ?? nonCanonical(where, step)
			if (unknown) return { ok: false, reason: unknown }
			if (step.parallel === undefined) {
				specs.push(spec(step))
				continue
			}
			if (!Array.isArray(step.parallel)) return { ok: false, reason: "a chain step's parallel is not a list" }
			for (const rawTask of step.parallel) {
				if (!isObject(rawTask)) return { ok: false, reason: "a parallel task is not an object" }
				const task = present(rawTask)
				const unknownTask = unknownField("task", task, TASK_FIELDS) ?? nonCanonical("task", task)
				if (unknownTask) return { ok: false, reason: unknownTask }
				specs.push(spec(task))
			}
		}
	}
	if (specs.length === 0 && text(params.agent) !== undefined) specs.push(spec(params))
	if (specs.length === 0 && action === "schedule.create") return { ok: false, reason: "the schedule names no agent child-gates can check" }
	return action === undefined ? { ok: true, specs, starts: true } : { ok: true, specs }
}

type Scope = "builtin" | "package" | "user" | "project"
const SCOPE_RANK: Record<Scope, number> = { builtin: 0, package: 1, user: 2, project: 3 }

export type Frontmatter = { name?: string; machine?: string; runner?: string; tools?: string; disabled?: string; package?: string; aliases?: string }

/**
 * The frontmatter fields child-gates reads, parsed as pi-subagents' parseFrontmatter does: `key: value` lines, quotes
 * dropped from a quoted value, and a key with an empty value or `|`/`>` taking the more-indented lines below it.
 */
export function readFrontmatter(source: string): Frontmatter | undefined {
	const normalized = source.replace(/\r\n/g, "\n")
	if (!normalized.startsWith("---")) return undefined
	const end = normalized.indexOf("\n---", 3)
	if (end === -1) return undefined
	const fields: Record<string, string> = {}
	let blockKey: string | undefined
	let blockIndent = 0
	let block: string[] = []
	const flush = () => {
		if (blockKey === undefined) return
		const lines = block.filter((line, index) => line.trim() !== "" || (index > 0 && index < block.length - 1))
		const prefix = lines.join("\n").match(/^[ \t]+(?=\S)/m)?.[0] ?? ""
		fields[blockKey] = lines.map((line) => (line.startsWith(prefix) ? line.slice(prefix.length) : line)).join("\n").trim()
		blockKey = undefined
		block = []
	}
	for (const line of normalized.slice(4, end).split("\n")) {
		const indent = line.search(/\S|$/)
		const trimmed = line.trim()
		if (trimmed.startsWith("#") && blockKey === undefined) continue
		if (blockKey !== undefined && (indent > blockIndent || trimmed === "")) {
			block.push(line)
			continue
		}
		flush()
		const match = /^([\w-]+):\s*(.*)$/.exec(line)
		if (!match?.[1]) continue
		const raw = (match[2] ?? "").trim()
		const quote = raw[0]
		const list = ["tools", "excludeTools"].includes(match[1]) && (quote === '"' || quote === "'") && (raw.includes(`${quote},`) || raw.includes(`, ${quote}`))
		const quoted = !list && (quote === '"' || quote === "'") && raw.length >= 2 && raw.endsWith(quote)
		const value = quoted ? raw.slice(1, -1) : raw
		if (!quoted && (value === "" || [">", ">-", "|", "|-"].includes(value))) {
			blockKey = match[1]
			blockIndent = indent
			continue
		}
		fields[match[1]] = value
	}
	flush()
	const pick = (key: keyof Frontmatter) => (fields[key] !== undefined && fields[key] !== "" ? { [key]: fields[key] } : {})
	return { ...pick("name"), ...pick("machine"), ...pick("runner"), ...pick("tools"), ...pick("disabled"), ...pick("package"), ...pick("aliases") }
}

/** A frontmatter name list (`a, b` or `- a` lines), each name unquoted, as pi-subagents' parseUnquotedList gives it. */
export function parseNameList(raw: string): string[] {
	return raw
		.split("\n")
		.flatMap((line) => {
			const value = line.trim()
			const item = /^-\s+(.+)$/.exec(value)?.[1]
			return (item === undefined || /^["']/.test(item) ? (item ?? value) : item.replace(/(?:^|\s)#.*$/, "")).split(",")
		})
		.map((value) => value.trim())
		.filter(Boolean)
		.map((value) => (value.length >= 2 && /^(["']).*\1$/.test(value) ? value.slice(1, -1) : value))
}

/**
 * The `type` of a runner frontmatter value, read only from the two shapes child-gates can parse exactly as YAML
 * would: a block whose column-0 lines are each `key: value` with one `type` key, or a one-line flow mapping that
 * starts with `type`. Anything else (anchors, tags, a second `type`, multi-line flow) is undefined, so the caller
 * refuses it rather than guess.
 */
export function runnerType(raw: string): string | undefined {
	const value = raw.trim()
	if (/[&*!|>]/.test(value)) return undefined
	const scalar = (text: string) => /^(["']?)([A-Za-z][\w-]*)\1$/.exec(text.trim())?.[2]
	if (value.startsWith("{")) {
		if (value.includes("\n") || (value.match(/type\s*:/g) ?? []).length !== 1) return undefined
		const flow = /^\{\s*type\s*:\s*([^,{}]+?)\s*(?:,[^{}]*)?\}$/.exec(value)
		return flow?.[1] === undefined ? undefined : scalar(flow[1])
	}
	const top = raw.split("\n").filter((line) => line.trim() !== "" && !/^\s/.test(line))
	if (top.some((line) => !/^[\w-]+:(?:\s|$)/.test(line))) return undefined
	const types = top.filter((line) => /^type:/.test(line))
	if (types.length !== 1) return undefined
	return scalar((types[0] as string).slice("type:".length))
}

export type AgentDefinition = { scope: Scope; name: string; machine?: string; runner?: string; tools?: string[] }

const MAX_DEPTH = 8

/** How placement reads a text file; a seam so a test can count the reads. */
export const io = { readText: (file: string): string => readFileSync(file, "utf8") }

/** What one launch has already read: listings, package manifests and agent files, by path. Never kept past the launch. */
let snapshot: Map<string, unknown> | undefined

/** Runs `run` with one read snapshot: the trusted and untrusted views and every child cwd share each read of a file. */
export function withSnapshot<T>(run: () => T): T {
	if (snapshot) return run()
	snapshot = new Map()
	try {
		return run()
	} finally {
		snapshot = undefined
	}
}

function memo<T>(key: string, compute: () => T): T {
	if (!snapshot) return compute()
	if (snapshot.has(key)) return snapshot.get(key) as T
	const value = compute()
	snapshot.set(key, value)
	return value
}

/** Every `*.md` agent file under `dir`, `.chain.md` excluded, without following into `node_modules`. */
function agentFiles(dir: string, depth = 0): string[] {
	return memo(`files:${depth}:${dir}`, () => scanAgentFiles(dir, depth))
}

function scanAgentFiles(dir: string, depth: number): string[] {
	if (depth > MAX_DEPTH) return []
	let entries: import("node:fs").Dirent[]
	try {
		entries = readdirSync(dir, { withFileTypes: true })
	} catch {
		return []
	}
	return entries.flatMap((entry) => {
		const full = path.join(dir, entry.name)
		if (entry.isDirectory()) return entry.name === "node_modules" || entry.name.startsWith(".") ? [] : agentFiles(full, depth + 1)
		return entry.name.endsWith(".md") && !entry.name.endsWith(".chain.md") ? [full] : []
	})
}

/** Whether a file defines `agent`: by its frontmatter name or file stem, with or without a package prefix, or by an alias. */
function definesAgent(file: string, frontmatter: Frontmatter, agent: string): boolean {
	const name = frontmatter.name ?? path.basename(file, ".md")
	const aliases = frontmatter.aliases ? parseNameList(frontmatter.aliases) : []
	return name === agent || agent.endsWith(`.${name}`) || aliases.includes(agent)
}

/** The runtime name pi-subagents gives the definition (`buildRuntimeName`): `<package>.<name>`, or the name alone. */
function runtimeName(file: string, frontmatter: Frontmatter): string {
	const name = frontmatter.name ?? path.basename(file, ".md")
	return frontmatter.package ? `${frontmatter.package.trim()}.${name}` : name
}

function readJson(file: string): Record<string, unknown> | undefined {
	return memo(`json:${file}`, () => {
		try {
			const parsed: unknown = JSON.parse(io.readText(file).replace(/^\uFEFF/, ""))
			return isObject(parsed) ? parsed : undefined
		} catch {
			return undefined
		}
	})
}

/** The frontmatter of an agent file; undefined when it is not a readable file or has none. */
function frontmatterOf(file: string): Frontmatter | undefined {
	return memo(`frontmatter:${file}`, () => {
		try {
			return statSync(file).isFile() ? readFrontmatter(io.readText(file)) : undefined
		} catch {
			return undefined
		}
	})
}

/** The installed package roots under `nodeModules`, scoped packages included. */
function npmPackageRoots(nodeModules: string): string[] {
	return memo(`npm:${nodeModules}`, () => scanNpmPackageRoots(nodeModules))
}

function scanNpmPackageRoots(nodeModules: string): string[] {
	let names: string[]
	try {
		names = readdirSync(nodeModules)
	} catch {
		return []
	}
	return names.flatMap((name) => {
		if (name.startsWith(".")) return []
		const full = path.join(nodeModules, name)
		if (!name.startsWith("@")) return [full]
		try {
			return readdirSync(full).map((child) => path.join(full, child))
		} catch {
			return []
		}
	})
}

/** Package roots of git sources under `<agentDir>/git/<host>/<path…>`: the directories that hold a package.json. */
function gitPackageRoots(dir: string, depth = 0): string[] {
	return memo(`git:${depth}:${dir}`, () => scanGitPackageRoots(dir, depth))
}

function scanGitPackageRoots(dir: string, depth: number): string[] {
	if (depth > 5) return []
	if (depth >= 3 && existsSync(path.join(dir, "package.json"))) return [dir]
	let entries: import("node:fs").Dirent[]
	try {
		entries = readdirSync(dir, { withFileTypes: true })
	} catch {
		return []
	}
	return entries.flatMap((entry) => (entry.isDirectory() && !entry.name.startsWith(".") ? gitPackageRoots(path.join(dir, entry.name), depth + 1) : []))
}

/** The agent directories a package's manifest declares in `pi-subagents.agents` or `pi.subagents.agents`. */
function packageAgentDirs(root: string): string[] {
	const manifest = readJson(path.join(root, "package.json"))
	if (!manifest) return []
	const pi = isObject(manifest.pi) ? manifest.pi : undefined
	const declared = [
		...(isObject(manifest["pi-subagents"]) && Array.isArray(manifest["pi-subagents"].agents) ? manifest["pi-subagents"].agents : []),
		...(pi && isObject(pi.subagents) && Array.isArray(pi.subagents.agents) ? pi.subagents.agents : []),
	]
	return declared.flatMap((dir) => (typeof dir === "string" ? [path.resolve(root, dir)] : []))
}

/** The nearest ancestor of `cwd` (itself included) with `.pi/agents`, `.agents` or `.pi/settings.json`; else `cwd`. */
export function projectRoot(cwd: string): string {
	let current = path.resolve(cwd)
	while (true) {
		if (["agents", "settings.json"].some((entry) => existsSync(path.join(current, ".pi", entry))) || existsSync(path.join(current, ".agents"))) return current
		const parent = path.dirname(current)
		if (parent === current) return path.resolve(cwd)
		current = parent
	}
}

function scanDirs(settings: Record<string, unknown> | undefined, base: string, home: string): string[] {
	const subagents = settings && isObject(settings.subagents) ? settings.subagents : undefined
	const dirs = subagents && Array.isArray(subagents.agentScanDirs) ? subagents.agentScanDirs : []
	return dirs.flatMap((dir) => {
		if (typeof dir !== "string" || !dir.trim()) return []
		const expanded = dir === "~" ? home : dir.startsWith("~/") ? path.join(home, dir.slice(2)) : dir
		return [path.resolve(base, expanded)]
	})
}

export type PlacementContext = {
	agentDir: string
	cwd: string
	home?: string
	/** pi-subagents' own `agents/` directory; defaults to the installed copy under the agent directory. */
	builtinDirs?: string[]
}

/** The definitions of `agent` in every scope pi-subagents reads, project scope included or not. */
export function findAgentDefinitions(agent: string, context: PlacementContext, includeProject: boolean): AgentDefinition[] {
	const home = context.home ?? homedir()
	const root = projectRoot(context.cwd)
	const userSettings = readJson(path.join(context.agentDir, "settings.json"))
	const projectSettings = includeProject ? readJson(path.join(root, ".pi", "settings.json")) : undefined
	const builtinDirs = context.builtinDirs ?? [path.join(context.agentDir, "npm", "node_modules", "pi-subagents", "agents"), path.join(context.agentDir, "extensions", "subagent", "agents")]
	const packageRoots = [
		...npmPackageRoots(path.join(context.agentDir, "npm", "node_modules")),
		...gitPackageRoots(path.join(context.agentDir, "git")),
		...(includeProject ? [root, ...npmPackageRoots(path.join(root, ".pi", "npm", "node_modules"))] : []),
	]
	const dirs: Array<[Scope, string]> = [
		...builtinDirs.map((dir): [Scope, string] => ["builtin", dir]),
		...packageRoots.flatMap(packageAgentDirs).map((dir): [Scope, string] => ["package", dir]),
		...[...scanDirs(userSettings, context.agentDir, home), path.join(context.agentDir, "agents"), path.join(home, ".agents")].map((dir): [Scope, string] => ["user", dir]),
		...(includeProject
			? [...scanDirs(projectSettings, path.join(root, ".pi"), home), path.join(root, ".agents"), path.join(root, ".pi", "agents")].map((dir): [Scope, string] => ["project", dir])
			: []),
	]
	const seen = new Set<string>()
	const found: AgentDefinition[] = []
	for (const [scope, dir] of dirs) {
		for (const file of agentFiles(dir)) {
			if (seen.has(file)) continue
			seen.add(file)
			const frontmatter = frontmatterOf(file)
			if (!frontmatter || !definesAgent(file, frontmatter, agent)) continue
			found.push({
				scope,
				name: runtimeName(file, frontmatter),
				...(frontmatter.machine ? { machine: frontmatter.machine } : {}),
				...(frontmatter.runner ? { runner: frontmatter.runner } : {}),
				...(frontmatter.tools !== undefined ? { tools: parseNameList(frontmatter.tools) } : {}),
			})
		}
	}
	return found
}

type Override = { machine?: string | false; tools?: string[] | false | "inherit"; byProvider: boolean; ambiguous?: string }

/**
 * What `subagents.agentOverrides` sets for the agent in one settings file, and whether a provider override sets a
 * machine or tools. pi-subagents keys overrides by the agent's runtime name; child-gates reads every key that could
 * name it (the call's spelling, the runtime name, and any `<package>.<name>`), and calls two that differ ambiguous.
 */
export function readOverride(settings: Record<string, unknown> | undefined, agent: string, runtime = agent): Override {
	const subagents = settings && isObject(settings.subagents) ? settings.subagents : undefined
	if (!subagents) return { byProvider: false }
	const localName = runtime.slice(runtime.lastIndexOf(".") + 1)
	const names = (record: Record<string, unknown>) =>
		Object.keys(record).filter((key) => key.trim() === agent || key.trim() === runtime || key.trim() === localName || key.trim().endsWith(`.${localName}`))
	const overrides = isObject(subagents.agentOverrides) ? subagents.agentOverrides : {}
	const keys = names(overrides)
	const distinct = new Set(keys.map((key) => JSON.stringify(overrides[key])))
	if (distinct.size > 1) return { byProvider: false, ambiguous: `subagents.agentOverrides has more than one entry that could name agent '${agent}'` }
	const override = keys.length > 0 ? overrides[keys[0] as string] : undefined
	if (override !== undefined && !isObject(override)) return { byProvider: false, ambiguous: `the subagents.agentOverrides entry for agent '${agent}' is not an object` }
	if (isObject(override) && "machine" in override && override.machine !== false && typeof override.machine !== "string") {
		return { byProvider: false, ambiguous: `the agentOverrides machine of agent '${agent}' is not a string` }
	}
	const machine = isObject(override) && "machine" in override ? (override.machine === false ? false : text(override.machine)) : undefined
	const rawTools = isObject(override) ? override.tools : undefined
	if (rawTools !== undefined && rawTools !== false && rawTools !== "inherit" && !(Array.isArray(rawTools) && rawTools.every((tool) => typeof tool === "string"))) {
		return { byProvider: false, ambiguous: `the agentOverrides tools of agent '${agent}' are not a list of names` }
	}
	const tools = rawTools === false || rawTools === "inherit" ? rawTools : Array.isArray(rawTools) ? rawTools.map((tool: string) => tool.trim()).filter(Boolean) : undefined
	const byProvider =
		isObject(subagents.agentOverridesByProvider) &&
		Object.values(subagents.agentOverridesByProvider).some(
			(agents) => isObject(agents) && names(agents).some((key) => isObject(agents[key]) && ("machine" in agents[key] || "tools" in agents[key])),
		)
	return { ...(machine !== undefined ? { machine } : {}), ...(tools !== undefined ? { tools } : {}), byProvider }
}

/** Where one child runs: here, in a local pane, on a machine (and whether its agent delegates), under an external runner, or unknown. */
export type Placement =
	| { kind: "local" }
	| { kind: "pane" }
	| { kind: "machine"; machine: string; delegates: boolean }
	| { kind: "external"; runner: string }
	| { kind: "ambiguous"; reason: string; missing?: true }

function applyTools(tools: string[] | undefined, override: Override["tools"]): string[] | undefined {
	if (override === undefined) return tools
	if (override === false || override === "inherit") return override === false ? [] : undefined
	return override
}

/** The placement of one child from its agent's definitions and overrides, found from `cwd`, project scope included or not. */
function agentPlacement(spec: LaunchSpec, agent: string, context: PlacementContext, includeProject: boolean): Placement {
	const definitions = findAgentDefinitions(agent, context, includeProject)
	if (definitions.length === 0) return { kind: "ambiguous", missing: true, reason: `child-gates found no definition of agent '${agent}', so it cannot tell where the child runs` }
	const top = Math.max(...definitions.map((definition) => SCOPE_RANK[definition.scope]))
	const winners = definitions.filter((definition) => SCOPE_RANK[definition.scope] === top)
	const shape = (definition: AgentDefinition) => JSON.stringify([definition.name, definition.machine ?? "", definition.runner ?? "", definition.tools ?? null])
	if (new Set(winners.map(shape)).size > 1) return { kind: "ambiguous", reason: `agent '${agent}' has more than one definition at the same priority, and they differ` }
	const definition = winners[0] as AgentDefinition
	if (definition.runner !== undefined) {
		const type = runnerType(definition.runner)
		if (type === undefined) return { kind: "ambiguous", reason: `agent '${agent}' has a runner child-gates cannot read` }
		if (type !== "pi") return { kind: "external", runner: type }
	}
	const user = readOverride(readJson(path.join(context.agentDir, "settings.json")), agent, definition.name)
	const project = includeProject ? readOverride(readJson(path.join(projectRoot(context.cwd), ".pi", "settings.json")), agent, definition.name) : { byProvider: false }
	const ambiguous = user.ambiguous ?? project.ambiguous
	if (ambiguous) return { kind: "ambiguous", reason: ambiguous }
	if (user.byProvider || project.byProvider) {
		return { kind: "ambiguous", reason: `subagents.agentOverridesByProvider sets a machine or tools for agent '${agent}', which depends on the model provider` }
	}
	if (spec.local) return { kind: "local" }
	const overridden = project.machine !== undefined ? project.machine : user.machine
	const machine = spec.machine ?? (overridden === false ? undefined : (overridden ?? definition.machine))
	if (machine === undefined) return { kind: "local" }
	// pi-subagents runs `machine: local` as a new pane, which drops the required-extension snapshot.
	if (machine === "local") return { kind: "pane" }
	const tools = applyTools(applyTools(definition.tools, user.tools), project.tools)
	return { kind: "machine", machine, delegates: (tools ?? []).some((tool) => DELEGATION_TOOLS.includes(tool)) }
}

const samePlacement = (a: Placement, b: Placement) => JSON.stringify(a) === JSON.stringify(b)

/** The placement found from one directory, comparing a trusted and an untrusted project. */
function placementFrom(spec: LaunchSpec, agent: string, context: PlacementContext): Placement {
	const trusted = agentPlacement(spec, agent, context, true)
	if (trusted.kind === "ambiguous") return trusted
	const untrusted = agentPlacement(spec, agent, context, false)
	// Without project trust pi-subagents does not find a project-only agent at all, so that launch never starts.
	if (untrusted.kind === "ambiguous") return untrusted.missing ? trusted : untrusted
	if (!samePlacement(trusted, untrusted)) return { kind: "ambiguous", reason: `where agent '${agent}' runs depends on whether this project is trusted` }
	return trusted
}

/**
 * Where the child of `spec` runs. pi-subagents finds the agent and its project overrides from the child's own cwd
 * (`resolveRequestedCwd`), so a launch with a cwd is resolved from there and from the session cwd, and must agree.
 */
export function resolvePlacement(spec: LaunchSpec, context: PlacementContext): Placement {
	return withSnapshot(() => resolveUnshared(spec, context))
}

function resolveUnshared(spec: LaunchSpec, context: PlacementContext): Placement {
	if (!spec.agent) {
		if (spec.machine) return { kind: "ambiguous", reason: "the launch names a machine but no agent, so child-gates cannot tell which agent runs there" }
		return { kind: "ambiguous", reason: "the launch names no agent, so child-gates cannot tell where the child runs" }
	}
	const here = placementFrom(spec, spec.agent, context)
	if (here.kind === "ambiguous" || spec.cwd === undefined) return here
	const childCwd = path.resolve(context.cwd, spec.cwd)
	if (childCwd === path.resolve(context.cwd)) return here
	const there = placementFrom(spec, spec.agent, { ...context, cwd: childCwd })
	if (there.kind === "ambiguous") return there
	if (!samePlacement(here, there)) return { kind: "ambiguous", reason: `agent '${spec.agent}' resolves differently in the child's cwd than in this session's` }
	return there
}
