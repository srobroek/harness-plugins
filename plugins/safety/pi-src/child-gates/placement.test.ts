import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import {
	CHAIN_STEP_FIELDS,
	HIDDEN_PLACEMENT,
	LAUNCH_TOOL_FIELDS,
	PI_SUBAGENTS_VERSION,
	type PlacementContext,
	parseLaunch,
	parseNameList,
	readFrontmatter,
	resolvePlacement,
	SUBAGENT_ACTIONS,
	SUBAGENT_FIELDS,
	SUBAGENT_OPTION_FIELDS,
	TASK_FIELDS,
} from "./placement.ts"

/** The pinned pi-subagents devDependency: the tests below fail when its launch shapes change. */
const PI_SUBAGENTS = path.join(import.meta.dir, "..", "..", "..", "..", "node_modules", "pi-subagents")
const piSubagents = (file: string) => import(path.join(PI_SUBAGENTS, "src", file))

const scratch: string[] = []
afterEach(() => {
	for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** A scratch root with `agent/` (the pi agent directory), `home/` and `project/`, holding `files`. */
function layout(files: Record<string, string>): PlacementContext {
	const root = realpathSync(mkdtempSync(path.join(tmpdir(), "child-gates-placement-")))
	scratch.push(root)
	for (const [file, contents] of Object.entries(files)) {
		mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
		writeFileSync(path.join(root, file), contents)
	}
	mkdirSync(path.join(root, "project", "src"), { recursive: true })
	return { agentDir: path.join(root, "agent"), home: path.join(root, "home"), cwd: path.join(root, "project", "src"), builtinDirs: [path.join(root, "builtin")] }
}

const agent = (name: string, fields: Record<string, string> = {}) =>
	`---\nname: ${name}\ndescription: test\n${Object.entries(fields)
		.map(([key, value]) => `${key}: ${value}\n`)
		.join("")}---\nbody\n`
const settingsWith = (subagents: unknown) => JSON.stringify({ subagents })
const specsOf = (toolName: string, input: unknown) => {
	const parsed = parseLaunch(toolName, input)
	return parsed.ok ? parsed.specs : parsed.reason
}

describe(`pinned to pi-subagents ${PI_SUBAGENTS_VERSION}`, () => {
	test("the installed devDependency is that version", () => {
		expect(JSON.parse(readFileSync(path.join(PI_SUBAGENTS, "package.json"), "utf8")).version).toBe(PI_SUBAGENTS_VERSION)
	})

	test("the subagent tool's fields, options and structured tasks and chain steps", async () => {
		const schemas = await piSubagents("extension/schemas.js")
		const structured = schemas.createSubagentParamsSchema({ params: new Set(["workflow"]), features: new Set(["workflow-scripts"]) })
		const top = new Set([...Object.keys(schemas.SubagentParams.properties), ...Object.keys(structured.properties)])
		expect([...SUBAGENT_FIELDS].sort()).toEqual([...top].sort())
		expect([...SUBAGENT_OPTION_FIELDS].sort()).toEqual([...schemas.SUBAGENT_OPTION_KEYS, "script"].sort())
		for (const key of Object.keys(structured.properties.tasks.items.properties)) expect(TASK_FIELDS).toContain(key)
		for (const key of Object.keys(structured.properties.chain.items.properties)) expect(CHAIN_STEP_FIELDS).toContain(key)
	})

	test("the subagent_launch fields", async () => {
		const { registerSubagentLaunchTool } = await piSubagents("extension/subagent-launch-tool.js")
		let parameters: { properties: Record<string, unknown> } | undefined
		registerSubagentLaunchTool({
			registerTool: (tool: { parameters: { properties: Record<string, unknown> } }) => {
				parameters = tool.parameters
			},
		})
		expect([...LAUNCH_TOOL_FIELDS].sort()).toEqual(Object.keys(parameters?.properties ?? {}).sort())
	})

	test("the management actions", async () => {
		const types = await piSubagents("shared/types.js")
		expect(SUBAGENT_ACTIONS).toEqual(types.SUBAGENT_ACTIONS)
	})

	test("a fresh local workflow child always carries cwd, and a placed one never does", () => {
		const source = readFileSync(path.join(PI_SUBAGENTS, "src", "runs", "foreground", "subagent-executor.js"), "utf8")
		expect(source).toContain("return requestedCwd ? path.resolve(runtimeCwd, requestedCwd) : runtimeCwd;")
		expect(source).toContain("const placed = request.machine !== undefined || ctxAgent?.machine !== undefined;")
		expect(source).toContain("const cwd = resume === undefined && !placed ? runCwd : undefined;")
	})

	test("a placed run cannot be resumed", async () => {
		const machines = await piSubagents("runs/shared/herdr-machine.js")
		expect(machines.PLACED_RESTORE_UNSUPPORTED).toContain("does not support fork, resume, or revival")
	})

	test("agentOverrides may set machine and tools, not runner", () => {
		const source = readFileSync(path.join(PI_SUBAGENTS, "src", "agents", "agents.js"), "utf8")
		const fields = /const BUILTIN_OVERRIDE_FIELDS = \{([^}]*)\}/.exec(source)?.[1] ?? ""
		expect(fields).toContain("machine: true")
		expect(fields).toContain("tools: true")
		expect(fields).not.toContain("runner")
	})

	test.each([
		["inline values", agent("coder", { machine: "box", tools: "read, bash, subagent" })],
		["quoted values", agent("coder", { machine: '"box"', tools: '"read", "subagent"' })],
		["block values", "---\nname: coder\nrunner:\n  type: external-cli\n  command: x\ntools:\n  - read\n  - subagent\n---\nbody\n"],
		["a comment line", "---\n# note\nname: coder\nmachine: box\n---\n"],
	])("frontmatter with %s reads as pi-subagents reads it", async (_name, source) => {
		const { parseFrontmatter, parseUnquotedList } = await piSubagents("agents/frontmatter.js")
		const real = parseFrontmatter(source).frontmatter
		const mine = readFrontmatter(source)
		expect(mine?.name).toBe(real.name)
		expect(mine?.machine).toBe(real.machine)
		expect(mine?.runner).toBe(real.runner)
		expect(mine?.tools === undefined ? undefined : parseNameList(mine.tools)).toEqual(parseUnquotedList(real.tools))
	})
})

describe("the children a launch tool call starts", () => {
	test("a single child, with the launch's machine", () => {
		expect(specsOf("subagent", { agent: "coder", task: "t" })).toEqual([{ agent: "coder" }])
		expect(specsOf("subagent", { agent: "coder", task: "t", options: { machine: "box" } })).toEqual([{ agent: "coder", machine: "box" }])
	})

	test("workflow tasks and chain steps, each with its own machine before the launch's", () => {
		const input = { tasks: [{ agent: "a", task: "t" }, { agent: "b", task: "t", machine: "other" }], options: { machine: "box" } }
		expect(specsOf("subagent", input)).toEqual([{ agent: "a", machine: "box" }, { agent: "b", machine: "other" }])
		expect(specsOf("subagent", { chain: [{ agent: "a" }, { parallel: [{ agent: "b", task: "t" }] }] })).toEqual([{ agent: "a" }, { agent: "b" }])
	})

	test("an unknown field, option, task field or action is refused", () => {
		expect(specsOf("subagent", { agent: "a", task: "t", placement: "box" })).toContain("does not recognise subagent field 'placement'")
		expect(specsOf("subagent", { agent: "a", options: { host: "box" } })).toContain("does not recognise subagent options field 'host'")
		expect(specsOf("subagent", { tasks: [{ agent: "a", task: "t", host: "box" }] })).toContain("does not recognise task field 'host'")
		expect(specsOf("subagent", { action: "teleport" })).toContain("does not recognise subagent action 'teleport'")
	})

	test("the string \"null\" counts as a missing field", () => {
		expect(specsOf("subagent", { agent: "coder", task: "t", workflow: "null", options: { machine: "null" } })).toEqual([{ agent: "coder" }])
	})

	test("management calls start no child; a workflow's children come through subagent_launch", () => {
		expect(specsOf("subagent", { action: "status", id: "x" })).toEqual([])
		expect(specsOf("subagent", { workflow: true })).toEqual([])
		expect(specsOf("subagent", { options: { script: "runs.all([])" } })).toEqual([])
	})

	test("a resume keeps its placement unless it names a machine; schedule.create is a launch", () => {
		expect(specsOf("subagent", { action: "resume", id: "x" })).toEqual([])
		expect(specsOf("subagent", { action: "resume", id: "x", agent: "coder", options: { machine: "box" } })).toEqual([{ agent: "coder", machine: "box" }])
		expect(specsOf("subagent", { action: "schedule.create", agent: "coder", task: "t", options: { at: "10m", machine: "box" } })).toEqual([{ agent: "coder", machine: "box" }])
	})

	test("a fresh workflow child with cwd runs locally; one without cwd is placed out of sight", () => {
		expect(specsOf("subagent_launch", { workflowRunId: "r", key: "k", agent: "coder", task: "t", cwd: "/p" })).toEqual([{ agent: "coder", local: true }])
		expect(specsOf("subagent_launch", { workflowRunId: "r", key: "k", agent: "coder", task: "t" })).toBe(HIDDEN_PLACEMENT)
		expect(HIDDEN_PLACEMENT).toContain("Place remote children with a direct subagent call")
		expect(specsOf("subagent_launch", { workflowRunId: "r", key: "k", resume: "run-1" })).toEqual([])
	})
})

describe("placement", () => {
	test("a machine in the tool call wins", () => {
		expect(resolvePlacement({ agent: "coder", machine: "box" }, layout({ "builtin/coder.md": agent("coder") }))).toEqual({ kind: "machine", machine: "box", delegates: false })
	})

	test("machine 'local' runs here", () => {
		expect(resolvePlacement({ agent: "coder", machine: "local" }, layout({ "builtin/coder.md": agent("coder") }))).toEqual({ kind: "local" })
	})

	test("a builtin agent without a machine runs locally", () => {
		expect(resolvePlacement({ agent: "coder" }, layout({ "builtin/coder.md": agent("coder") }))).toEqual({ kind: "local" })
	})

	test("a machine in the agent's frontmatter places it", () => {
		expect(resolvePlacement({ agent: "coder" }, layout({ "agent/agents/coder.md": agent("coder", { machine: "box" }) }))).toEqual({ kind: "machine", machine: "box", delegates: false })
	})

	test("an external runner in the frontmatter is reported, a pi runner is not", () => {
		const external = "---\nname: coder\nrunner:\n  type: external-cli\n  command: claude\n---\n"
		expect(resolvePlacement({ agent: "coder" }, layout({ "builtin/coder.md": external }))).toEqual({ kind: "external", runner: "external-cli" })
		expect(resolvePlacement({ agent: "coder" }, layout({ "builtin/coder.md": agent("coder", { runner: "{ type: pi }" }) }))).toEqual({ kind: "local" })
	})

	test("an agent with the subagent tool delegates; agentOverrides tools count", () => {
		const context = layout({ "builtin/coder.md": agent("coder", { machine: "box", tools: "read, subagent" }) })
		expect(resolvePlacement({ agent: "coder" }, context)).toEqual({ kind: "machine", machine: "box", delegates: true })
		const overridden = layout({
			"builtin/coder.md": agent("coder", { machine: "box", tools: "read" }),
			"agent/settings.json": settingsWith({ agentOverrides: { coder: { tools: ["read", "subagents_enable"] } } }),
		})
		expect(resolvePlacement({ agent: "coder" }, overridden)).toEqual({ kind: "machine", machine: "box", delegates: true })
	})

	test("a package agent's frontmatter counts", () => {
		const context = layout({
			"agent/npm/node_modules/@acme/agents/package.json": JSON.stringify({ name: "@acme/agents", pi: { subagents: { agents: ["./agents"] } } }),
			"agent/npm/node_modules/@acme/agents/agents/coder.md": agent("coder", { machine: "box" }),
		})
		expect(resolvePlacement({ agent: "coder" }, context)).toEqual({ kind: "machine", machine: "box", delegates: false })
	})

	test("a user agent overrides a builtin of the same name", () => {
		const context = layout({ "builtin/coder.md": agent("coder", { machine: "box" }), "agent/agents/coder.md": agent("coder") })
		expect(resolvePlacement({ agent: "coder" }, context)).toEqual({ kind: "local" })
	})

	test("agentOverrides in the user settings place the agent; a project override that differs depends on trust", () => {
		const user = layout({ "builtin/coder.md": agent("coder"), "agent/settings.json": settingsWith({ agentOverrides: { coder: { machine: "box" } } }) })
		expect(resolvePlacement({ agent: "coder" }, user)).toEqual({ kind: "machine", machine: "box", delegates: false })
		const both = layout({
			"builtin/coder.md": agent("coder"),
			"agent/settings.json": settingsWith({ agentOverrides: { coder: { machine: "box" } } }),
			"project/.pi/settings.json": settingsWith({ agentOverrides: { coder: { machine: false } } }),
		})
		expect(resolvePlacement({ agent: "coder" }, both).kind).toBe("ambiguous")
	})

	test("a project agent places the child in the project the launch runs in", () => {
		expect(resolvePlacement({ agent: "coder" }, layout({ "project/.pi/agents/coder.md": agent("coder", { machine: "box" }) }))).toEqual({ kind: "machine", machine: "box", delegates: false })
	})

	test("an agent with no definition is ambiguous, never local", () => {
		expect(resolvePlacement({ agent: "runtime-only" }, layout({})).kind).toBe("ambiguous")
	})

	test("two definitions of the same priority that differ are ambiguous", () => {
		const context = layout({ "agent/agents/a/coder.md": agent("coder"), "agent/agents/b/coder.md": agent("coder", { machine: "box" }) })
		expect(resolvePlacement({ agent: "coder" }, context).kind).toBe("ambiguous")
	})

	test("a provider override that sets a machine is ambiguous", () => {
		const context = layout({ "builtin/coder.md": agent("coder"), "agent/settings.json": settingsWith({ agentOverridesByProvider: { acme: { coder: { machine: "box" } } } }) })
		expect(resolvePlacement({ agent: "coder" }, context).kind).toBe("ambiguous")
	})
})
