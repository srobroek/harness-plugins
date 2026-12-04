import { describe, expect, test } from "bun:test"
import { parse, tokenize as tokenizeShellCommand } from "./shell-command.ts"
import { shellQuoteBalanced, tokenizeShell } from "./shell-tokenizer.ts"

type Tokenizer = (command: string) => unknown[] | null

const tokenizers: Record<string, Tokenizer> = {
  shellTokenizer: (command) => tokenizeShell(command).map(({ value }) => value),
  shellCommand: (command) => tokenizeShellCommand(command),
}

function values(result: unknown[] | null): string[] {
  if (result === null) return []
  return result.map((token) => {
    if (typeof token === "string") return token
    if (token !== null && typeof token === "object") {
      if ("value" in token && typeof token.value === "string") return token.value
      if ("text" in token && typeof token.text === "string") return token.text
    }
    throw new Error(`unexpected token ${String(token)}`)
  })
}

const unquoted = [
  "env",
  "FOO=1",
  "cat",
  "|",
  "tee",
  "/tmp/out",
  "&",
  "&",
  "printf",
  "%s",
  "nested 'quotes'",
  ">out",
  ";",
  "echo",
  "after",
  "\n",
  "$(",
  "bd",
  "close",
  "bead-1",
  ")",
  "\n",
  "echo",
  "done",
]

const command =
  "env FOO=1 cat <<EOF | tee /tmp/out && printf '%s' \"nested 'quotes'\" >out; echo after\n$(bd close bead-1)\nEOF\necho done"
const quotedCommand = command.replace("<<EOF", "<<'EOF'")

describe("shared shell tokenizer corpus", () => {
  test("all remaining isolated tokenizer paths agree on executable values", () => {
    const results = Object.fromEntries(
      Object.entries(tokenizers).map(([name, tokenize]) => [name, values(tokenize(command))]),
    )
    for (const result of Object.values(results)) expect(result).toEqual(unquoted)
  })

  test("quoted heredoc bodies are inert for every remaining tokenizer path", () => {
    for (const tokenize of Object.values(tokenizers)) {
      const result = values(tokenize(quotedCommand))
      expect(result).not.toContain("bd")
      expect(result).not.toContain("close")
      expect(result).toEqual([
        "env",
        "FOO=1",
        "cat",
        "|",
        "tee",
        "/tmp/out",
        "&",
        "&",
        "printf",
        "%s",
        "nested 'quotes'",
        ">out",
        ";",
        "echo",
        "after",
        "\n",
        "echo",
        "done",
      ])
    }
  })
})

describe("backslash inside double quotes", () => {
  test("an escaped double quote keeps the word open, so the command stays parseable", () => {
    const command = 'grep -rn "registerTool\\|name: \\"beads_" pi-src | head -30'
    expect(shellQuoteBalanced(command)).toBe(true)
    expect(parse(command).unknown).toBe(false)
    expect(tokenizeShell(command).map((token) => token.value)).toEqual(["grep", "-rn", 'registerTool\\|name: "beads_', "pi-src", "|", "head", "-30"])
  })

  test("only $, backtick, double quote, backslash and newline are escaped", () => {
    expect(tokenizeShell('echo "a\\$b \\`c\\` \\\\ \\(d"').map((token) => token.value)).toEqual(["echo", "a$b `c` \\ \\(d"])
    expect(tokenizeShell('echo "a\\\nb"').map((token) => token.value)).toEqual(["echo", "ab"])
  })

  test("an unclosed double quote after an escaped one is still unbalanced", () => {
    expect(shellQuoteBalanced('echo "a \\" b')).toBe(false)
  })

  test("a backslash inside single quotes escapes nothing", () => {
    expect(shellQuoteBalanced("echo 'a\\' b")).toBe(true)
    expect(shellQuoteBalanced("echo 'a\\' b'")).toBe(false)
    expect(tokenizeShell("echo 'a\\b'").map((token) => token.value)).toEqual(["echo", "a\\b"])
  })
})
