/**
 * `safety_secret_store`: store a new secret without a shell. The value is generated here from a CSPRNG,
 * or read from the stdout of a command run as argv with no shell, and only ever leaves this process on a
 * child's stdin: the JSON item template piped to `op item create --vault <vault> -`, or the value piped
 * to `fnox set NAME --provider <store>`. It never reaches an argv, an environment, a log, an error or the
 * result, and its buffers are zeroed once the store is done.
 *
 * A failure names the stage, the exit code and, for `op`, its stderr with the value redacted and control
 * characters removed. Nothing is retried, so a 1Password approval that fails or times out stops the call.
 */

import { realpathSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, isAbsolute, resolve } from "node:path"
import { type ExternalDirectory, externalDirectories, sessionRoots } from "@srobroek/opencode-lib/external-directories"
import { type ConfigSnapshot, readConfigSnapshot, VALUE_STORE_TYPES } from "@srobroek/opencode-lib/fnox-config"
import { EXIT_GRACE_MS, killChild, supervise } from "@srobroek/opencode-lib/subprocess"

export const STORE_ACTION = "safety_secret_store"
/** The permission each command run asks for; the plugin turns an `allow` into an `ask`. */
export const COMMAND_ACTION = "safety_secret_command"
/** The most stdout a command may print; more stops it. */
export const STDOUT_CAP = 64 * 1024
export const MIN_ENTROPY_BITS = 128
export const MAX_LENGTH = 4096
export const COMMAND_TIMEOUT_MS = 120_000
/** `op` waits for the user to approve in 1Password. */
export const OP_TIMEOUT_MS = 120_000
export const FNOX_TIMEOUT_MS = 60_000

export type Charset = "hex" | "base64url" | "alnum" | "ascii-printable"

const UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ"
const LOWER = "abcdefghijklmnopqrstuvwxyz"
const DIGITS = "0123456789"
/** Printable ASCII without the space, which fnox would trim from either end. */
const PRINTABLE = Array.from({ length: 0x7e - 0x21 + 1 }, (_, i) => String.fromCharCode(0x21 + i)).join("")

const ALPHABETS: Record<Charset, Uint8Array> = {
  hex: new TextEncoder().encode("0123456789abcdef"),
  base64url: new TextEncoder().encode(`${UPPER}${LOWER}${DIGITS}-_`),
  alnum: new TextEncoder().encode(`${UPPER}${LOWER}${DIGITS}`),
  "ascii-printable": new TextEncoder().encode(PRINTABLE),
}

export class SecretStoreError extends Error {}

const fail = (message: string): never => {
  throw new SecretStoreError(`safety_secret_store: ${message}`)
}

export type OnePasswordTarget = {
  kind: "1password"
  vault: string
  item: string
  field: string
  tags: string[]
  provider?: string
}
export type FnoxStoreTarget = { kind: "fnox-store"; provider: string }
export type Target = OnePasswordTarget | FnoxStoreTarget

export type StoreRequest = {
  name: string
  target: Target
  source: { kind: "generate"; charset: Charset; length: number } | { kind: "command"; argv: string[]; cwd?: string }
  config?: string
  description?: string
}

const NAME = /^[A-Z][A-Z0-9_]*$/
const FIELD = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/
const PROVIDER = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/
// biome-ignore lint/suspicious/noControlCharactersInRegex: the point is to refuse control characters.
const CONTROL = /[\u0000-\u001f\u007f]/

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function only(record: Record<string, unknown>, keys: readonly string[], what: string): void {
  const extra = Object.keys(record).filter((key) => !keys.includes(key))
  if (extra.length > 0) fail(`${what} has unknown field ${extra.join(", ")}`)
}

/** A short single-line string: no control characters, at most `max` characters. */
function text(value: unknown, what: string, max = 200): string {
  if (typeof value !== "string" || value.length === 0 || value.length > max || CONTROL.test(value)) {
    return fail(`${what} must be a non-empty line of at most ${max} characters`)
  }
  return value
}

function count(value: unknown, what: string): number {
  if (!Number.isInteger(value) || (value as number) < 1) return fail(`${what} must be a positive integer`)
  return value as number
}

function parseTarget(value: unknown): Target {
  if (!isRecord(value)) return fail("target must be an object")
  if (value.kind === "1password") {
    only(value, ["kind", "vault", "item", "field", "tags", "provider"], "target")
    const item = text(value.item, "target.item")
    if (item.includes("/")) fail("target.item may not contain '/', which ends the item in a fnox reference")
    const field = value.field === undefined ? "credential" : text(value.field, "target.field", 64)
    if (!FIELD.test(field)) fail("target.field must be a field id such as credential")
    const tags = value.tags === undefined ? [] : value.tags
    if (!Array.isArray(tags) || tags.length > 20) fail("target.tags must be a list of at most 20 tags")
    const target: OnePasswordTarget = {
      kind: "1password",
      vault: text(value.vault, "target.vault"),
      item,
      field,
      tags: (tags as unknown[]).map((tag) => text(tag, "target.tags[]", 100)),
    }
    if (target.vault.includes("/")) fail("target.vault may not contain '/', which would break an op:// reference")
    if (value.provider !== undefined) target.provider = provider(value.provider, "target.provider")
    return target
  }
  if (value.kind === "fnox-store") {
    only(value, ["kind", "provider"], "target")
    return { kind: "fnox-store", provider: provider(value.provider, "target.provider") }
  }
  return fail('target.kind must be "1password" or "fnox-store"')
}

function provider(value: unknown, what: string): string {
  const name = text(value, what, 64)
  if (!PROVIDER.test(name)) fail(`${what} must be a fnox provider name`)
  return name
}

function parseGenerate(value: unknown): StoreRequest["source"] {
  if (!isRecord(value)) return fail("generate must be an object")
  only(value, ["charset", "bytes", "length"], "generate")
  const charset = value.charset as Charset
  if (typeof charset !== "string" || !Object.hasOwn(ALPHABETS, charset)) {
    return fail("generate.charset must be hex, base64url, alnum or ascii-printable")
  }
  if ((value.bytes === undefined) === (value.length === undefined)) fail("generate takes one of bytes or length")
  const bits = Math.log2(ALPHABETS[charset].length)
  // `bytes` asks for that much entropy: the characters it takes in this charset (hex 2 per byte, base64url 4 per 3).
  const length = value.bytes !== undefined ? Math.ceil((count(value.bytes, "generate.bytes") * 8) / bits) : count(value.length, "generate.length")
  if (length * bits < MIN_ENTROPY_BITS - 1e-9) fail(`generate must give at least ${MIN_ENTROPY_BITS} bits (16 bytes)`)
  if (length > MAX_LENGTH) fail(`generate gives at most ${MAX_LENGTH} characters`)
  return { kind: "generate", charset, length }
}

function parseCommand(value: unknown): StoreRequest["source"] {
  if (!isRecord(value)) return fail("command must be an object")
  only(value, ["argv", "cwd"], "command")
  const argv = value.argv
  if (!Array.isArray(argv) || argv.length === 0 || argv.some((word) => typeof word !== "string" || word.includes("\0"))) {
    return fail("command.argv must be a non-empty list of strings")
  }
  if ((argv[0] as string) === "") fail("command.argv[0] must name a program")
  return { kind: "command", argv: [...(argv as string[])], ...(value.cwd === undefined ? {} : { cwd: text(value.cwd, "command.cwd", 4096) }) }
}

/** The validated request; throws a SecretStoreError naming the first bad field. */
export function parseRequest(input: unknown): StoreRequest {
  if (!isRecord(input)) return fail("input must be an object")
  only(input, ["name", "target", "generate", "command", "config", "description"], "input")
  if (typeof input.name !== "string" || !NAME.test(input.name) || input.name.length > 128) {
    fail("name must match ^[A-Z][A-Z0-9_]*$")
  }
  if ((input.generate === undefined) === (input.command === undefined)) fail("give exactly one of generate or command")
  const request: StoreRequest = {
    name: input.name as string,
    target: parseTarget(input.target),
    source: input.generate !== undefined ? parseGenerate(input.generate) : parseCommand(input.command),
  }
  if (input.config !== undefined) {
    request.config = text(input.config, "config", 4096)
    if (request.config.startsWith("-")) fail("config must be a file path")
  }
  if (input.description !== undefined) request.description = text(input.description, "description")
  return request
}

/** `length` characters drawn uniformly from the charset: random bytes past the largest multiple of its size are dropped. */
export function generateSecret(
  charset: Charset,
  length: number,
  random: (bytes: Uint8Array) => void = (bytes) => void crypto.getRandomValues(bytes),
): Uint8Array {
  const alphabet = ALPHABETS[charset]
  const limit = 256 - (256 % alphabet.length)
  const out = new Uint8Array(length)
  const pool = new Uint8Array(Math.max(64, length))
  let filled = 0
  try {
    while (filled < length) {
      random(pool)
      for (let i = 0; i < pool.length && filled < length; i++) {
        const byte = pool[i] as number
        if (byte < limit) out[filled++] = alphabet[byte % alphabet.length] as number
      }
    }
  } finally {
    pool.fill(0)
  }
  return out
}

function validUtf8(bytes: Uint8Array): boolean {
  for (let i = 0; i < bytes.length; ) {
    const lead = bytes[i] as number
    if (lead < 0x80) {
      i++
      continue
    }
    const tail = lead >= 0xc2 && lead <= 0xdf ? 1 : lead >= 0xe0 && lead <= 0xef ? 2 : lead >= 0xf0 && lead <= 0xf4 ? 3 : -1
    if (tail < 0) return false
    let point = lead & (0x3f >> tail)
    for (let k = 1; k <= tail; k++) {
      const next = bytes[i + k]
      if (next === undefined || (next & 0xc0) !== 0x80) return false
      point = (point << 6) | (next & 0x3f)
    }
    const min = tail === 1 ? 0x80 : tail === 2 ? 0x800 : 0x10000
    if (point < min || point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff)) return false
    i += tail + 1
  }
  return true
}

/** A command's stdout as the secret: one trailing newline (LF or CRLF) dropped; refused when empty, with a NUL byte or not UTF-8. */
export function commandSecret(stdout: Uint8Array): Uint8Array {
  let end = stdout.length
  if (stdout[end - 1] === 0x0a) end -= stdout[end - 2] === 0x0d ? 2 : 1
  if (end === 0) fail("the command printed no value")
  const value = stdout.slice(0, end)
  if (value.includes(0) || !validUtf8(value)) {
    value.fill(0)
    fail("the command printed a NUL byte or text that is not UTF-8")
  }
  return value
}

/** Unicode White_Space, which fnox's trim of a piped value removes from either end. */
function whitespace(point: number): boolean {
  return (
    (point >= 0x09 && point <= 0x0d) ||
    point === 0x20 ||
    point === 0x85 ||
    point === 0xa0 ||
    point === 0x1680 ||
    (point >= 0x2000 && point <= 0x200a) ||
    point === 0x2028 ||
    point === 0x2029 ||
    point === 0x202f ||
    point === 0x205f ||
    point === 0x3000
  )
}

/** The code point of the valid UTF-8 sequence starting at `at`. */
function pointAt(bytes: Uint8Array, at: number): number {
  const lead = bytes[at] as number
  const tail = lead < 0x80 ? 0 : lead < 0xe0 ? 1 : lead < 0xf0 ? 2 : 3
  let point = tail === 0 ? lead : lead & (0x3f >> tail)
  for (let k = 1; k <= tail; k++) point = (point << 6) | ((bytes[at + k] as number) & 0x3f)
  return point
}

/** Whether valid UTF-8 `bytes` start or end with whitespace, read without making a string of them. */
function edgeWhitespace(bytes: Uint8Array): boolean {
  if (bytes.length === 0) return false
  let last = bytes.length - 1
  while (last > 0 && ((bytes[last] as number) & 0xc0) === 0x80) last--
  return whitespace(pointAt(bytes, 0)) || whitespace(pointAt(bytes, last))
}

const OPENSSH_HEADER = new TextEncoder().encode("-----BEGIN OPENSSH PRIVATE KEY-----")
/** The label of the SSH Key item's private key field; the reference adds `?ssh-format=openssh`. */
export const SSH_KEY_FIELD = "private key"

/** Whether `value` is an OpenSSH private key, which is stored as a 1Password SSH Key item. */
export function isOpenSshKey(value: Uint8Array): boolean {
  return OPENSSH_HEADER.every((byte, i) => value[i] === byte)
}

/** The field the item keeps the value in, as fnox names it: `item/<this>`. */
export function itemField(target: OnePasswordTarget, value: Uint8Array): string {
  return isOpenSshKey(value) ? `${SSH_KEY_FIELD}?ssh-format=openssh` : target.field
}

/**
 * The JSON template `op item create -` reads: the value is escaped byte by byte, never held as a string.
 * An OpenSSH private key becomes an SSH Key item (category SSH_KEY, field `private key`, type SSHKEY).
 */
export function itemTemplate(target: OnePasswordTarget, value: Uint8Array): Uint8Array {
  const encoder = new TextEncoder()
  const ssh = isOpenSshKey(value)
  const field = ssh
    ? `{"id":"private_key","label":${JSON.stringify(SSH_KEY_FIELD)},"type":"SSHKEY","value":"`
    : `{"id":${JSON.stringify(target.field)},"label":${JSON.stringify(target.field)},"type":"CONCEALED","value":"`
  const head = encoder.encode(
    `{"title":${JSON.stringify(target.item)},"category":"${ssh ? "SSH_KEY" : "API_CREDENTIAL"}","tags":${JSON.stringify(target.tags)},"fields":[${field}`,
  )
  const tail = encoder.encode(`"}]}`)
  let size = head.length + tail.length
  for (const byte of value) size += byte === 0x22 || byte === 0x5c ? 2 : byte < 0x20 ? 6 : 1
  const out = new Uint8Array(size)
  out.set(head)
  let at = head.length
  const hex = encoder.encode("0123456789abcdef")
  for (const byte of value) {
    if (byte === 0x22 || byte === 0x5c) {
      out[at++] = 0x5c
      out[at++] = byte
    } else if (byte < 0x20) {
      out.set([0x5c, 0x75, 0x30, 0x30, hex[byte >> 4] as number, hex[byte & 15] as number], at)
      at += 6
    } else {
      out[at++] = byte
    }
  }
  out.set(tail, at)
  return out
}

export type RunOptions = {
  cwd: string
  env: Record<string, string>
  /** Bytes for the child's stdin; without it stdin is /dev/null. */
  stdin?: Uint8Array
  /** Capture stdout up to this many bytes; more stops the child. Without it stdout is discarded. */
  capture?: number
  /** Capture up to this many bytes of stderr, truncated beyond it. Without it stderr is discarded. */
  captureStderr?: number
  /**
   * Give the child a true pipe on stdin. `op` reads a piped template only from a FIFO/pipe, and Bun's own
   * stdin pipe is a socketpair on macOS, so `op` ignores it; a `cat |` in a shell supplies a real one.
   */
  pipeStdin?: boolean
  /** Kill what is left of the child's process group once the child exits. */
  reap?: boolean
  timeoutMs: number
  signal?: AbortSignal
}

export type RunResult =
  | { kind: "exited"; exitCode: number; stdout?: Uint8Array; stderr?: Uint8Array }
  | { kind: "overflow" | "timeout" | "aborted" | "lost" | "unstarted" }

/** Runs `argv` with no shell; stderr is discarded unless `captureStderr` is set. */
export type Runner = (argv: string[], options: RunOptions) => Promise<RunResult>

type Capture = { done: Promise<{ bytes: Uint8Array; overflow: boolean; cancelled: boolean }>; cancel: () => void }

/** Read `stream` up to `cap` bytes; past that, zero what was read and call `onOverflow`. `cancel` ends the read early. */
function readCapped(stream: ReadableStream<Uint8Array>, cap: number, onOverflow: () => void): Capture {
  const reader = stream.getReader()
  let cancelled = false
  const cancel = () => {
    cancelled = true
    void reader.cancel().catch(() => undefined)
  }
  const done = (async () => {
    const chunks: Uint8Array[] = []
    let total = 0
    let overflow = false
    try {
      for (;;) {
        const chunk = await reader.read()
        if (chunk.done) break
        total += chunk.value.length
        if (total > cap) {
          chunk.value.fill(0)
          overflow = true
          onOverflow()
          void reader.cancel().catch(() => undefined)
          break
        }
        chunks.push(chunk.value)
      }
    } catch {
      // A cancelled read ends the capture.
    }
    const keep = !overflow && !cancelled
    const bytes = new Uint8Array(keep ? total : 0)
    let at = 0
    for (const chunk of chunks) {
      if (keep) bytes.set(chunk, at)
      at += chunk.length
      chunk.fill(0)
    }
    return { bytes, overflow, cancelled }
  })()
  return { done, cancel }
}

/** Read `stream` to its end, keeping the first `cap` bytes. */
async function readTruncated(stream: ReadableStream<Uint8Array>, cap: number): Promise<Uint8Array> {
  const reader = stream.getReader()
  const kept = new Uint8Array(cap)
  let size = 0
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      const take = Math.min(chunk.value.length, cap - size)
      kept.set(chunk.value.subarray(0, take), size)
      size += take
    }
  } catch {
    // A broken pipe ends the read with what was kept.
  }
  return kept.slice(0, size)
}

/** Resolves `"late"` once `ms` pass, unless `promise` settles first. */
function within<T>(promise: Promise<T>, ms: number): Promise<T | "late"> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<"late">((resolve) => {
    timer = setTimeout(() => resolve("late"), ms)
  })
  return Promise.race([promise, late]).finally(() => clearTimeout(timer))
}

/**
 * The child leads its own process group, so a timeout or an overflow ends its descendants too. Its
 * stdout must close within a grace period after it exits: a descendant that keeps the pipe open ends
 * the run as `lost`, its group is killed and nothing it printed is kept.
 */
export const runChild: Runner = async (argv, options) => {
  let child: ReturnType<typeof Bun.spawn>
  // `"$0" "$@"` carries argv as words; the shell sees no value and expands nothing.
  const spawned = options.stdin && options.pipeStdin ? ["/bin/sh", "-c", 'cat | exec "$0" "$@"', ...argv] : argv
  try {
    child = Bun.spawn(spawned, {
      cwd: options.cwd,
      env: options.env,
      stdin: options.stdin ? "pipe" : "ignore",
      stdout: options.capture !== undefined ? "pipe" : "ignore",
      stderr: options.captureStderr !== undefined ? "pipe" : "ignore",
      detached: true,
    })
  } catch {
    return { kind: "unstarted" }
  }
  const errors =
    options.captureStderr !== undefined && child.stderr instanceof ReadableStream
      ? readTruncated(child.stderr as ReadableStream<Uint8Array>, options.captureStderr)
      : undefined
  const capture =
    options.capture !== undefined && child.stdout instanceof ReadableStream
      ? readCapped(child.stdout as ReadableStream<Uint8Array>, options.capture, () => killChild(child, true))
      : undefined
  // supervise reads no pipe here: stdout goes through the capped reader alone.
  const run = supervise(
    { pid: child.pid, exited: child.exited, kill: (signal) => child.kill(signal) },
    { timeoutMs: options.timeoutMs, group: true, ...(options.signal ? { signal: options.signal } : {}) },
  )
  if (options.stdin) {
    const sink = child.stdin as import("bun").FileSink
    try {
      sink.write(options.stdin)
      await sink.flush()
      await sink.end()
    } catch {
      // A child that exits without reading its stdin fails on its own exit code.
    }
  }
  const outcome = await run
  let captured = capture === undefined ? undefined : await within(capture.done, EXIT_GRACE_MS)
  if (options.reap) killChild(child, true)
  const stderr = errors === undefined ? undefined : await within(errors, EXIT_GRACE_MS)
  if (captured === "late") {
    killChild(child, true)
    capture?.cancel()
    ;(await capture?.done)?.bytes.fill(0)
    return { kind: "lost" }
  }
  if (captured?.overflow) return { kind: "overflow" }
  if (outcome.kind !== "exited") {
    captured?.bytes.fill(0)
    captured = undefined
    return { kind: outcome.kind }
  }
  return {
    kind: "exited",
    exitCode: outcome.exitCode,
    ...(captured ? { stdout: captured.bytes } : {}),
    ...(stderr && stderr !== "late" ? { stderr } : {}),
  }
}

/** Where the value goes: the canonical config file fnox writes and the provider it uses. */
export type Destination = { file: string; provider: string }

export type StoreDeps = {
  /** The session's directory: fnox runs here and a relative path resolves against it. */
  directory: string
  /** Canonical directories inside which a config file needs no `external_directory` approval. */
  roots: readonly string[]
  env: Record<string, string>
  which: (bin: string, cwd: string) => string | null
  /** The canonical path of an existing file, symlinks resolved; `undefined` when it does not exist. */
  realpath: (path: string) => string | undefined
  /** A fresh read of the fnox config fnox loads with `--config=<path>`; `undefined` when it cannot be read. */
  snapshot: (path: string) => ConfigSnapshot | undefined
  /** The home directory whose `~/.config/fnox` the snapshot reads. */
  home?: string
  /** Asks `external_directory` for a config outside `roots`; throws when refused. */
  askExternal: (external: ExternalDirectory[]) => Promise<void>
  /** Asks to store `request` into `destination` (no value exists yet); throws when refused. */
  askStore: (request: StoreRequest, destination: Destination) => Promise<void>
  /** Asks to run one command, showing argv and cwd; throws when refused. */
  askCommand: (argv: string[], cwd: string) => Promise<void>
  run: Runner
  random?: (bytes: Uint8Array) => void
  signal?: AbortSignal
}

export type StoreResult = { name: string; reference: string; stored: true } | { name: string; provider: string; stored: true }

/** What the model reads about `safety_secret_store`; every host registers the tool with this text. */
export const SECRET_STORE_DESCRIPTION =
  "Store a new secret in 1Password or a fnox store without a shell: generated, or the stdout of a command you name.\n" +
  "The value never reaches a command line, an environment, a log, an error or this result. `generate` draws from a " +
  "CSPRNG. `command` runs argv with no shell after the user allows that run; its stdout, one trailing newline trimmed " +
  "and at most 64 KiB, is the value. Target `1password` pipes the item JSON to `op item create --vault <vault> -` (an OpenSSH private key becomes an SSH Key item, referenced as `<item>/private key?ssh-format=openssh`), then " +
  "records `fnox set NAME '<item>/<field>'` with the config's 1Password provider. Target `fnox-store` pipes the value " +
  "to `fnox set NAME --provider <p>` for a value-store provider and replaces an existing value. A failure gives the " +
  "stage, exit code and op's redacted stderr, and is not retried."

/** The model-facing schema of `safety_secret_store`; `parseRequest` checks every field again. */
export const SECRET_STORE_INPUT = {
  type: "object",
  properties: {
    name: { type: "string", pattern: "^[A-Z][A-Z0-9_]*$", description: "fnox secret name" },
    target: {
      type: "object",
      description:
        '{kind:"1password", vault, item, field?="credential", tags?, provider?} or {kind:"fnox-store", provider} (a value-store provider such as host)',
      properties: {
        kind: { type: "string", enum: ["1password", "fnox-store"] },
        vault: { type: "string" },
        item: { type: "string", description: "1Password item title; no '/'" },
        field: { type: "string" },
        tags: { type: "array", items: { type: "string" } },
        provider: { type: "string", description: "fnox provider; for 1password, default the only 1Password provider" },
      },
      required: ["kind"],
    },
    generate: {
      type: "object",
      description: "A CSPRNG value of at least 128 bits: one of bytes (entropy) or length (characters)",
      properties: {
        charset: { type: "string", enum: ["hex", "base64url", "alnum", "ascii-printable"] },
        bytes: { type: "integer" },
        length: { type: "integer" },
      },
      required: ["charset"],
    },
    command: {
      type: "object",
      description: "Run argv with no shell after asking the user; runs with your permission; approve only commands you trust. Its stdout is the value",
      properties: { argv: { type: "array", items: { type: "string" }, minItems: 1 }, cwd: { type: "string" } },
      required: ["argv"],
    },
    config: { type: "string", description: "Existing fnox config file fnox gets as --config (default fnox.toml); outside the project asks first" },
    description: { type: "string", description: "fnox secret description" },
  },
  required: ["name", "target"],
  additionalProperties: false,
} as const

/** The question every command run asks, whatever the host's permission rules say. */
export const COMMAND_QUESTION = `Run this command for ${STORE_ACTION}? Its stdout becomes the secret and is never shown.`

/** The store prompt's resource: the secret name, where its value goes and the config fnox writes. */
export function storeResource(request: StoreRequest, destination: Destination): string {
  const target = request.target
  const where =
    target.kind === "1password"
      ? `1password ${target.vault}/${target.item}/${target.field} (fnox provider ${destination.provider})`
      : `fnox provider ${destination.provider}`
  return `${request.name} -> ${where} in ${destination.file}`
}

/** argv as one shell-quoted line, for the command prompt. */
export function displayArgv(argv: readonly string[]): string {
  return argv.map((word) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`)).join(" ")
}

/** The process environment with unset entries dropped, as a child's environment. */
export function stringEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => typeof entry[1] === "string"))
}

/** The canonical path of an existing file or directory, symlinks resolved; `undefined` when missing. */
function canonical(path: string): string | undefined {
  try {
    return realpathSync(path)
  } catch {
    return undefined
  }
}

/** The machine-facing dependencies for a session in `directory`; each host adds its own prompts and signal. */
export function localStoreDeps(
  directory: string,
  env: Record<string, string>,
  home: string,
): Pick<StoreDeps, "directory" | "roots" | "env" | "home" | "which" | "realpath" | "snapshot" | "run"> {
  return {
    directory,
    roots: sessionRoots(directory).map((root) => canonical(root) ?? root),
    env,
    home,
    which: (bin, cwd) => Bun.which(bin, { PATH: env.PATH ?? "", cwd }),
    realpath: canonical,
    // A fresh read every time: the tool compares the config before and after the value is obtained.
    snapshot: (path) => readConfigSnapshot(directory, path, home),
    run: runChild,
  }
}

function onPath(deps: StoreDeps, bin: string, cwd: string): string {
  return deps.which(bin, cwd) ?? fail(`${bin} is not on PATH`)
}

/** Why a run failed, with the stage and exit code only. */
function outcome(result: RunResult, stage: string): string | undefined {
  if (result.kind === "exited") return result.exitCode === 0 ? undefined : `${stage} failed (exit ${result.exitCode})`
  if (result.kind === "overflow") return `${stage} printed more than ${STDOUT_CAP / 1024} KiB`
  if (result.kind === "timeout") return `${stage} timed out`
  if (result.kind === "aborted") return `${stage} was cancelled`
  if (result.kind === "unstarted") return `${stage} could not start`
  return `${stage} ended without an exit status`
}

const STDERR_CAP = 4096
const STDERR_SHOWN = 300

/** Whether `needle` occurs in `hay` at `at`. */
function occursAt(hay: Uint8Array, needle: Uint8Array, at: number): boolean {
  for (let i = 0; i < needle.length; i++) if (hay[at + i] !== needle[i]) return false
  return true
}

/**
 * What a child said on stderr, safe to show: the value and each of its lines of 8 bytes or more are
 * replaced with `[redacted]`, control characters become spaces and the text is cut at 300 characters.
 */
export function redactedStderr(stderr: Uint8Array | undefined, value: Uint8Array): string {
  if (stderr === undefined || stderr.length === 0) return ""
  const secrets: Uint8Array[] = [value]
  for (let start = 0, i = 0; i <= value.length; i++) {
    if (i === value.length || value[i] === 0x0a) {
      if (i - start >= 8) secrets.push(value.subarray(start, i))
      start = i + 1
    }
  }
  const kept: number[] = []
  const mark = new TextEncoder().encode("[redacted]")
  for (let at = 0; at < stderr.length; ) {
    const hit = secrets.find((secret) => secret.length > 0 && occursAt(stderr, secret, at))
    if (hit) {
      kept.push(...mark)
      at += hit.length
    } else {
      kept.push(stderr[at++] as number)
    }
  }
  // biome-ignore lint/suspicious/noControlCharactersInRegex: the point is to drop control characters.
  const text = new TextDecoder().decode(new Uint8Array(kept)).replace(/[\u0000-\u001f\u007f]+/g, " ").trim()
  return text.length > STDERR_SHOWN ? `${text.slice(0, STDERR_SHOWN)}...` : text
}

/** A stop can land mid-write, so a cancelled write may or may not have stored the value. */
function unsure(failure: string): string {
  return failure.endsWith("was cancelled") ? "; the write may have completed, so check the store before retrying" : ""
}

function quoted(word: string): string {
  return `'${word.replaceAll("'", "'\\''")}'`
}

/** The provider to record the reference with: the named one, or the only 1Password provider; fails closed otherwise. */
function onePasswordProvider(target: OnePasswordTarget, snapshot: ConfigSnapshot): string {
  const providers = snapshot.ofType("1password")
  if (target.provider !== undefined) {
    if (!providers.includes(target.provider)) fail(`provider ${target.provider} is not a 1Password provider in every fnox config`)
    return target.provider
  }
  if (providers.length !== 1) {
    fail(`found ${providers.length} 1Password providers in the fnox config; name one with target.provider`)
  }
  return providers[0] as string
}

/** The provider the target writes with, checked against one config snapshot; fails closed when uncertain. */
function validProvider(target: Target, snapshot: ConfigSnapshot): string {
  if (target.kind === "1password") return onePasswordProvider(target, snapshot)
  const type = snapshot.typeOf(target.provider)
  if (type === undefined || !VALUE_STORE_TYPES.has(type)) {
    fail(`provider ${target.provider} is not a value store in every fnox config (type ${type ?? "unknown"}); use a 1Password target`)
  }
  return target.provider
}

/** The value: generated here, or the stdout of the command after the user allows it. */
async function obtain(request: StoreRequest, deps: StoreDeps): Promise<Uint8Array> {
  const source = request.source
  if (source.kind === "generate") return generateSecret(source.charset, source.length, deps.random)
  const cwd = source.cwd === undefined ? deps.directory : isAbsolute(source.cwd) ? source.cwd : resolve(deps.directory, source.cwd)
  const program = source.argv[0] as string
  const resolved = program.includes("/") ? program : onPath(deps, program, cwd)
  await deps.askCommand(source.argv, cwd)
  const result = await deps.run([resolved, ...source.argv.slice(1)], {
    cwd,
    env: deps.env,
    capture: STDOUT_CAP,
    // Nothing the command started may outlive it and edit the config after the recheck.
    reap: true,
    timeoutMs: COMMAND_TIMEOUT_MS,
    ...(deps.signal ? { signal: deps.signal } : {}),
  })
  const stdout = result.kind === "exited" ? result.stdout : undefined
  try {
    const failure = outcome(result, "the command")
    if (failure !== undefined) return fail(`${failure} for ${request.name}; nothing was stored`)
    return commandSecret(stdout ?? new Uint8Array())
  } finally {
    stdout?.fill(0)
  }
}

/**
 * Why the child environment could point fnox at a config the provider checks did not read: they read
 * `~/.config/fnox`, so a fnox config override or another XDG config home fails closed.
 */
export function configEnvironmentRefusal(env: Readonly<Record<string, string>>, home: string): string | undefined {
  for (const name of ["FNOX_CONFIG_DIR", "FNOX_CONFIG"]) if (env[name] !== undefined) return `${name} is set`
  const xdg = env.XDG_CONFIG_HOME
  if (xdg !== undefined && xdg !== "" && resolve(xdg) !== resolve(home, ".config")) return "XDG_CONFIG_HOME is not ~/.config"
  return undefined
}

/**
 * Store a secret. The config is pinned: fnox gets `--config=<canonical path>`, a path outside the session
 * asks `external_directory`, and the provider is checked against one snapshot of the files fnox loads.
 * After the value is obtained (a command may have run), a fresh snapshot must have the same digest and
 * pass the same check before anything is written. Throws a SecretStoreError naming the stage, never the value.
 */
export async function storeSecret(input: unknown, deps: StoreDeps): Promise<StoreResult> {
  const request = parseRequest(input)
  const { name, target } = request
  const fnox = onPath(deps, "fnox", deps.directory)
  const op = target.kind === "1password" ? onPath(deps, "op", deps.directory) : undefined
  const overridden = configEnvironmentRefusal(deps.env, deps.home ?? homedir())
  if (overridden !== undefined) fail(`${overridden}, so fnox may read a config this check did not; unset it and retry`)
  const requested = resolve(deps.directory, request.config ?? "fnox.toml")
  const file = deps.realpath(requested) ?? fail(`fnox config ${requested} does not exist; create it first`)
  const external = externalDirectories([dirname(file)], deps.roots)
  if (external.length > 0) await deps.askExternal(external)
  const before = deps.snapshot(file) ?? fail(`could not read the fnox config ${file}, so the provider is uncertain`)
  const provider = validProvider(target, before)
  const fnoxSet = (positionals: string[]) => [
    fnox,
    `--config=${file}`,
    "set",
    `--provider=${provider}`,
    ...(request.description === undefined ? [] : [`--description=${request.description}`]),
    "--",
    ...positionals,
  ]
  const common = { cwd: deps.directory, env: deps.env, ...(deps.signal ? { signal: deps.signal } : {}) }

  await deps.askStore(request, { file, provider })
  const value = await obtain(request, deps)
  let stdin: Uint8Array | undefined
  try {
    // A command may have rewritten the config: re-read it, with no cached data, before any write.
    const changed = `the fnox config changed while the value for ${name} was obtained; nothing was stored`
    const after = deps.snapshot(file)
    if (after === undefined) return fail(changed)
    if (after.digest !== before.digest || deps.realpath(requested) !== file || validProvider(target, after) !== provider) fail(changed)
    // Last point where a stop writes nothing: past it the write below runs to its end.
    if (deps.signal?.aborted === true) fail(`stopped before writing ${name}; nothing was stored`)
    if (target.kind === "fnox-store") {
      if (edgeWhitespace(value)) {
        fail(`the value for ${name} starts or ends with whitespace, which fnox would trim; nothing was stored`)
      }
      stdin = value
      const failure = outcome(await deps.run(fnoxSet([name]), { ...common, stdin, timeoutMs: FNOX_TIMEOUT_MS }), "fnox set")
      if (failure !== undefined) fail(`${failure} storing ${name}; not retried${unsure(failure)}`)
      return { name, provider, stored: true }
    }
    stdin = itemTemplate(target, value)
    const run = await deps.run([op as string, "item", "create", `--vault=${target.vault}`, "-"], {
      ...common,
      stdin,
      pipeStdin: true,
      captureStderr: STDERR_CAP,
      timeoutMs: OP_TIMEOUT_MS,
    })
    const created = outcome(run, "op item create")
    if (created !== undefined) {
      const said = run.kind === "exited" ? redactedStderr(run.stderr, value) : ""
      fail(`${created} storing ${name}${said === "" ? "" : `: ${said}`}; not retried${unsure(created)}`)
    }
    // `item/field` resolves in the provider's vault; a full op:// reference names the vault the item went to.
    const short = `${target.item}/${itemField(target, value)}`
    const reference = after.setting(provider, "vault") === target.vault ? short : `op://${target.vault}/${short}`
    // Critical section: the item exists, so recording its reference ignores the signal; a stop
    // here would leave an item nothing points to. The stop is honored once this returns.
    const recorded = outcome(
      await deps.run(fnoxSet([name, reference]), { cwd: common.cwd, env: common.env, timeoutMs: FNOX_TIMEOUT_MS }),
      "fnox set",
    )
    if (recorded !== undefined) {
      fail(`${recorded} after the 1Password item was created; record it with \`fnox set ${name} ${quoted(reference)} --provider ${provider}\``)
    }
    return { name, reference, stored: true }
  } finally {
    stdin?.fill(0)
    value.fill(0)
  }
}
