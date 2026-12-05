// A deterministic stand-in for a model. The prompt line `handle: cat0, cat1` lists the categories it
// answers. Cost grows with the prompt length, and latency with it, plus a fixed per-case offset, so a
// bloated prompt costs more and runs slower. No clock, no randomness: the same input gives the same row.
export function ask(prompt, testCase) {
  const handled = (/^handle:(.*)$/m.exec(prompt)?.[1] ?? "").split(",").map((s) => s.trim())
  const words = prompt.split(/\s+/).filter(Boolean).length
  const inputTokens = words + 10
  const text = handled.includes(testCase.category) ? JSON.stringify({ answer: testCase.expected }) : JSON.stringify({ answer: "I do not know" })
  const outputTokens = 5
  const offset = (Number(testCase.id.slice(1)) % 7) * 0.01
  return {
    text,
    usage: { input: inputTokens, output: outputTokens },
    cost_usd: (inputTokens + outputTokens) * 0.00001,
    latency_s: 0.2 + words * 0.002 + offset,
  }
}
