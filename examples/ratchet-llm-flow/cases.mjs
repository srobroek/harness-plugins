// The cases of the flow: 20 questions in 4 categories. The fake model answers a question only when
// the prompt names its category, so a prompt that names more categories passes more cases.
export const CASES = Array.from({ length: 20 }, (_, i) => ({
  id: `c${String(i + 1).padStart(2, "0")}`,
  category: `cat${i % 4}`,
  question: `Question ${i + 1} about topic ${i % 4}`,
  expected: `answer-${i % 4}`,
}))
