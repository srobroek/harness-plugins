import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import {
	CHAIN_STEP_FIELDS,
	LAUNCH_TOOL_FIELDS,
	PI_SUBAGENTS_VERSION,
	io,
	type PlacementContext,
	parseLaunch,
	parseNameList,
	RESUME_UNVERIFIED,
	readFrontmatter,
	resolvePlacement,
	runnerType,
	withSnapshot,
	SCHEDULED_WORKFLOW,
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
		expect(specsOf("subagent", { workflow: "./scripts/fanout.js" })).toEqual([])
		expect(specsOf("subagent", { workflow: "review-fanout", args: { n: 2 } })).toEqual([])
		expect(specsOf("subagent", { workflow: "  " })).toContain("is not true, a script path or a workflow name")
		expect(specsOf("subagent", { action: "status", id: "x" })).toEqual([])
		expect(specsOf("subagent", { workflow: true })).toEqual([])
		expect(specsOf("subagent", { options: { script: "runs.all([])" } })).toEqual([])
	})

	test("a resume names the run it resumes, by full id; one without an id, or by dir, or with steps, is refused", () => {
		expect(parseLaunch("subagent", { action: "resume", id: "x", message: "go on" })).toEqual({ ok: true, specs: [], starts: true, resumeOf: "x" })
		expect(parseLaunch("subagent", { action: "resume", id: "x", options: { index: 1 } })).toMatchObject({ ok: true, resumeOf: "x" })
		expect(specsOf("subagent", { action: "resume", message: "go on" })).toBe(RESUME_UNVERIFIED)
		expect(specsOf("subagent", { action: "resume", id: "x", options: { dir: "/tmp/run" } })).toBe(RESUME_UNVERIFIED)
		expect(specsOf("subagent", { action: "resume", id: "x", chain: [{ agent: "coder", task: "t" }] })).toBe(RESUME_UNVERIFIED)
		expect(parseLaunch("subagent_launch", { workflowRunId: "r", key: "k", resume: "run-1" })).toEqual({ ok: true, specs: [], starts: true, resumeOf: "run-1" })
		expect(parseLaunch("subagent", { action: "status", id: "x" })).toEqual({ ok: true, specs: [] })
		expect(parseLaunch("subagent", { agent: "coder", task: "t" })).toMatchObject({ ok: true, starts: true })
	})

	test("schedule.create is a launch", () => {
		expect(specsOf("subagent", { action: "schedule.create", agent: "coder", task: "t", options: { at: "10m", machine: "box" } })).toEqual([{ agent: "coder", machine: "box" }])
	})

	test("a schedule of a workflow script is refused: its children start on a tick, unchecked", () => {
		expect(specsOf("subagent", { action: "schedule.create", workflow: true, options: { at: "10m" } })).toBe(SCHEDULED_WORKFLOW)
		expect(specsOf("subagent", { action: "schedule.create", options: { at: "10m", script: "runs.all([])" } })).toBe(SCHEDULED_WORKFLOW)
		expect(specsOf("subagent", { action: "schedule.create", options: { at: "10m" } })).toContain("names no agent")
	})

	describe("coercion agrees with pi-subagents' own normalization (P1-2)", () => {
		const flatten = async (input: Record<string, unknown>) => {
			const { flattenSubagentToolOptions } = await piSubagents("extension/subagent-options.js")
			return flattenSubagentToolOptions(structuredClone(input)) as Record<string, unknown>
		}

		test('a top-level workflow of "false" is dropped by both, so the direct launch is checked', async () => {
			const input = { agent: "coder", task: "t", workflow: "false", options: { machine: "box" } }
			const real = await flatten(input)
			expect(real.workflow).toBeUndefined()
			expect(real.machine).toBe("box")
			expect(specsOf("subagent", input)).toEqual([{ agent: "coder", machine: "box" }])
		})

		test("a numeric machine that pi-subagents coerces to a string is refused", async () => {
			const input = { agent: "coder", task: "t", options: { machine: 7 } }
			expect((await flatten(input)).machine).toBe("7")
			expect(specsOf("subagent", input)).toContain("field 'machine' is not a string")
		})

		test.each([
			["a boolean machine", { agent: "coder", task: "t", options: { machine: true } }],
			['a string workflow "true"', { workflow: "true" }],
			["a numeric task machine", { tasks: [{ agent: "coder", task: "t", machine: 7 }] }],
			["a non-string cwd", { agent: "coder", task: "t", cwd: 1 }],
			["a machine given twice with different values", { agent: "coder", task: "t", machine: "a", options: { machine: "b" } }],
		])("%s is refused", (_name, input) => {
			expect(typeof specsOf("subagent", input)).toBe("string")
		})
	})

	test("a fresh workflow child with cwd runs locally; one without cwd is placed on a machine and admitted", () => {
		expect(specsOf("subagent_launch", { workflowRunId: "r", key: "k", agent: "coder", task: "t", cwd: "/p" })).toEqual([{ agent: "coder", cwd: "/p", local: true }])
		expect(specsOf("subagent_launch", { workflowRunId: "r", key: "k", agent: "coder", task: "t" })).toEqual([])
		expect(specsOf("subagent_launch", { workflowRunId: "r", key: "k", resume: "run-1" })).toEqual([])
	})
})

describe("one read per file in a launch (snapshot)", () => {
	const reads = (run: () => void) => {
		const seen: string[] = []
		const original = io.readText
		const spy = spyOn(io, "readText").mockImplementation((file: string) => (seen.push(file), original(file)))
		try {
			run()
		} finally {
			spy.mockRestore()
		}
		return seen
	}

	test("a single placement reads each agent file once, though it builds a trusted and an untrusted view", () => {
		const context = layout({ "builtin/coder.md": agent("coder"), "agent/settings.json": settingsWith({}) })
		const seen = reads(() => resolvePlacement({ agent: "coder" }, context))
		expect(seen.length).toBeGreaterThan(0)
		expect(new Set(seen).size).toBe(seen.length)
	})

	test("a batch of specs in one snapshot reads each file once, and a later launch reads afresh", () => {
		const context = layout({ "builtin/coder.md": agent("coder"), "agent/settings.json": settingsWith({}) })
		const specs = [{ agent: "coder" }, { agent: "coder" }, { agent: "coder", cwd: ".." }]
		const seen = reads(() => withSnapshot(() => specs.map((spec) => resolvePlacement(spec, context))))
		expect(new Set(seen).size).toBe(seen.length)
		const again = reads(() => resolvePlacement({ agent: "coder" }, context))
		expect(again.length).toBeGreaterThan(0)
	})
})

describe("placement", () => {
	test("a machine in the tool call wins", () => {
		expect(resolvePlacement({ agent: "coder", machine: "box" }, layout({ "builtin/coder.md": agent("coder") }))).toEqual({ kind: "machine", machine: "box", delegates: false })
	})

	test("machine 'local' is a new pane, which drops the gates", () => {
		expect(resolvePlacement({ agent: "coder", machine: "local" }, layout({ "builtin/coder.md": agent("coder") }))).toEqual({ kind: "pane" })
	})

	describe("the directory pi-subagents resolves the agent from (P1-3)", () => {
		test("a child cwd in another project whose agent is placed is ambiguous, not local", () => {
			const context = layout({ "builtin/coder.md": agent("coder"), "other/.pi/agents/coder.md": agent("coder", { machine: "box" }) })
			const other = path.join(path.dirname(path.dirname(context.cwd)), "other")
			expect(resolvePlacement({ agent: "coder" }, context)).toEqual({ kind: "local" })
			expect(resolvePlacement({ agent: "coder", cwd: other }, context).kind).toBe("ambiguous")
		})

		test("a child cwd whose project overrides the agent onto an external runner is caught there", () => {
			const context = layout({ "builtin/coder.md": agent("coder"), "other/.pi/agents/coder.md": "---\nname: coder\nrunner:\n  type: external-cli\n  command: x\n---\n" })
			const other = path.join(path.dirname(path.dirname(context.cwd)), "other")
			expect(resolvePlacement({ agent: "coder", cwd: other }, context).kind).not.toBe("local")
		})

		test("a child cwd inside the same project resolves the same", () => {
			const context = layout({ "builtin/coder.md": agent("coder") })
			expect(resolvePlacement({ agent: "coder", cwd: ".." }, context)).toEqual({ kind: "local" })
		})
	})

	describe("the resolver reads definitions and overrides as pi-subagents does (P1-4)", () => {
		test("an override keyed by the package-qualified runtime name applies to the bare call name", () => {
			const context = layout({
				"builtin/coder.md": agent("coder", { package: "acme" }),
				"agent/settings.json": settingsWith({ agentOverrides: { "acme.coder": { machine: "box" } } }),
			})
			expect(resolvePlacement({ agent: "coder" }, context)).toEqual({ kind: "machine", machine: "box", delegates: false })
		})

		test("two override keys that could name the agent and differ are ambiguous", () => {
			const context = layout({
				"builtin/coder.md": agent("coder"),
				"agent/settings.json": settingsWith({ agentOverrides: { coder: { machine: "box" }, "acme.coder": { machine: "far" } } }),
			})
			expect(resolvePlacement({ agent: "coder" }, context).kind).toBe("ambiguous")
		})

		test("override tool names are trimmed", () => {
			const context = layout({
				"builtin/coder.md": agent("coder", { machine: "box" }),
				"agent/settings.json": settingsWith({ agentOverrides: { coder: { tools: ["read", " subagent "] } } }),
			})
			expect(resolvePlacement({ agent: "coder" }, context)).toEqual({ kind: "machine", machine: "box", delegates: true })
		})

		test("a non-string override machine is ambiguous", () => {
			const context = layout({ "builtin/coder.md": agent("coder"), "agent/settings.json": settingsWith({ agentOverrides: { coder: { machine: 7 } } }) })
			expect(resolvePlacement({ agent: "coder" }, context).kind).toBe("ambiguous")
		})

		test("an agent found by alias is resolved", () => {
			const context = layout({ "builtin/coder.md": agent("coder", { aliases: "dev", machine: "box" }) })
			expect(resolvePlacement({ agent: "dev" }, context)).toEqual({ kind: "machine", machine: "box", delegates: false })
		})

		test.each([
			["type: external-cli\ncommand: x", "external-cli"],
			['type: "pi"', "pi"],
			["{ type: external-job, provider: p }", "external-job"],
			["command: echo type: pi\ntype: external-cli", "external-cli"],
			["command: x\n  type: pi", undefined],
			["type: pi\ntype: external-cli", undefined],
			["type: &a pi", undefined],
			["- type: pi", undefined],
		])("reads runner %j as %s, and refuses what it cannot read exactly", (raw, expected) => {
			expect(runnerType(raw)).toBe(expected)
		})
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
