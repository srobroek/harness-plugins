import { Plugin } from "@opencode/plugin"
import type { Context } from "@opencode/plugin/promise/plugin"
import { type McpServers, parseMcpOptions, registerMcp } from "@srobroek/opencode-lib/mcp"
import manifest from "../../common/.mcp.json" with { type: "json" }

/** The part of a `.mcp.json` server the docs adapter reads; `optionalHeaders` and `enabled` are `agent-plugins` extensions. */
export type DocsManifest = {
  mcpServers: Record<string, { url: string; enabled?: boolean; optionalHeaders?: Record<string, string> }>
}

/** The servers that start off (`"enabled": false`); OpenCode adds them only when the `mcpServers` option says so. */
export function offByDefault(source: DocsManifest): string[] {
  return Object.entries(source.mcpServers)
    .filter(([, server]) => server.enabled === false)
    .map(([name]) => name)
}

/**
 * Every server of `source` as OpenCode takes it: its URL, and each `optionalHeaders` header (header name to
 * environment variable) only when the variable is set. The static `headers` of the manifest are for the
 * harnesses that expand `${VAR}` themselves.
 */
export function serversFrom(source: DocsManifest, env: Record<string, string | undefined>): McpServers {
  const servers: McpServers = {}
  for (const [name, server] of Object.entries(source.mcpServers)) {
    const headers = Object.fromEntries(
      Object.entries(server.optionalHeaders ?? {}).flatMap(([header, variable]) => (env[variable] ? [[header, env[variable]]] : [])),
    )
    servers[name] = { type: "http", url: server.url, ...(Object.keys(headers).length > 0 ? { headers } : {}) }
  }
  return servers
}

// `common/.mcp.json` is the one place the endpoints and the defaults are written: the other harnesses read
// the same file, and the bundle inlines it.
const docsManifest: DocsManifest = manifest

/** Off unless the `mcpServers` option turns them on. */
export const OFF_BY_DEFAULT = offByDefault(docsManifest)

/** The documentation servers. Context7 sends `CONTEXT7_API_KEY` only when it is set. */
export function docsServers(env: Record<string, string | undefined> = process.env): McpServers {
  return serversFrom(docsManifest, env)
}

// Both servers answer without sign-in; OpenCode would otherwise try OAuth on a remote server.
// Both speak MCP 2026-07-28, so `pool` shares one connection across locations.
const EXTRA = { context7: { oauth: false, pool: true }, openaiDeveloperDocs: { oauth: false, pool: true } }

export async function setupDocs(ctx: Context, env: Record<string, string | undefined> = process.env) {
  const options = parseMcpOptions(ctx.options as Record<string, unknown>)
  const { registration } = await registerMcp(ctx, docsServers(env), options, { off: OFF_BY_DEFAULT, extra: EXTRA, env })
  return () => registration.dispose()
}

export default Plugin.define({
  id: "srobroek.docs",
  setup: (ctx) => setupDocs(ctx),
})
