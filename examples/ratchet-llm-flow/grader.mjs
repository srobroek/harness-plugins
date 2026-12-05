// The grader: pass is 1 when the answer equals the expected one; schema_valid is a gate.
export function grade(text, testCase) {
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return { pass: 0, schema_valid: false }
  }
  const valid = typeof parsed?.answer === "string"
  return { pass: valid && parsed.answer === testCase.expected ? 1 : 0, schema_valid: valid }
}
