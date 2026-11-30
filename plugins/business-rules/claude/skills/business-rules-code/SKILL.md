---
name: business-rules-code
description: "Use to code business rules in host code: named guards, rule tables, and the engine adapter: check first, no silent pass, errors, explanations."
metadata:
  opencode/autoinvoke: false
---

# Business rules in host code

This skill covers the code around a rule, wherever the rule lives. That code is a named guard, a rule table that code
reads, or the adapter around a rule engine. The `business-rules-guide` skill says which place fits. The
`business-rules-cel` standard defines the adapter's five operations (P4). This skill says how to write them and the
code that calls them. The `business-rules-cel` skill's references list the packages and gotchas for each language:
`python.md`, `go.md`, `rust.md`, `typescript.md` and `gotchas.md`.

## Named guards

- A guard is a pure function with a domain name, such as `can_close_order(order)`. It takes the records as arguments
  and does no I/O. Pass the time in as an argument (`now`). Never read the clock inside a guard.
- If anyone will ask why, return the decision with its reason. For example:
  `Decision(allowed=False, rule="order.close.open_invoices", reason="2 invoices are open")`. A bare `bool` is enough
  only for a guard that nobody audits.
- A guard can lack the data to decide. Give it a third outcome for that case: an explicit "unknown" or a typed error.
  For missing data it returns that outcome.
- Define each guard once. Every call site calls it. Another layer that needs the answer, such as a UI, shows the
  result that the owner computed. It can also call the same function through an API. It does not re-implement the
  guard.
- Test a guard as code, with a table of cases over each boundary (the `quality-testing` skill).

## Rule tables read by code

A rule table holds the values of a rule as data. Examples are thresholds and rates, or lists and mappings. The logic stays in
a named guard that reads the table.

- Keep the table in a file with a JSON Schema, authored in TypeSpec like every other contract. Validate it at load.
  If any row is invalid, refuse the whole table. Report every issue with its path.
- Give the table a closed set of columns. A column that starts to hold operators (`">="`) or field names turns the
  table into an expression language. Do not grow an interpreter. Move the conditions to CEL under the
  `business-rules-cel` standard.
- Decide how rows combine: the first match wins, or exactly one row must match. Test for overlapping rows and for
  gaps. A "no match" is an explicit default row or an error, never an implied pass.
- Load the table once, at startup or on a change, not on each call.

## The engine adapter

### One adapter per runtime

- All calls to a rule engine go through one adapter module per runtime. The adapter has P4's five operations. Two are `load()` and `check()`. Three are `program()`, `eval()` and
  `identity()`. No other module imports the engine.
- Only the adapter knows the engine's API, its options and its error forms. A change of engine changes that one
  module.
- Two runtimes have two adapters. An example is a Python host and a Go checking tool in CI. Both run the same case
  files (`business-rules-testing`).

### Checking at load

At load, an adapter under the portability profile does these steps in order:

1. Hash the descriptor-set bytes that it read. If the SHA-256 differs from the manifest's, refuse them.
2. Build the environment from the profile manifest. Refuse an extension version outside its own inventory. Also
   refuse an option that it cannot set.
3. Check every standalone expression and collect every issue. Each issue has its path in its file. It also has a line, a column and a caret.
4. Check the output type of each expression against its slot, for example `bool` for a guard.
5. Verify each bundle: the profile digest and the checker of record. Also verify each payload's SHA-256 and each
   source's SHA-256 (`business-rules-cel`, P2).

Steps 1 and 5 exist only for that profile. A native-only adapter (`business-rules-cel`, the native-only path) has no
descriptor set and no bundle. It builds the typed environment from the generated declarations, with the same
inventory check. It checks every rule and its slot type. It evaluates only the rules that passed the check.

A refusal stops the load. It names the file and the command that fixes it, such as the project's rules compile
command. Never check a rule lazily, at its first evaluation.

### No silent pass

- An evaluation has three outcomes: a value, a different value, or "unknown" because the rule failed to evaluate.
  Make the result type force the caller to handle "unknown". An example is a `Value | EvalError` union that the caller
  matches on.
- A gate whose rule is "unknown" does not pass. Record a finding with an unknown result.
- A slot with no rule fails the load. A slot that may be empty says so in its contract.
- Never wrap an evaluation in a catch-all that turns an exception into `true` or `false`.

### Error values versus exceptions

- CEL reports an evaluation error as a value. cel-expr-python returns a value whose type is `ERROR`. cel-go's
  `Program.Eval` returns a non-nil `error`. For cel-core and @bufbuild/cel, pin the form with an adapter test. The
  spike did not record it.
- The adapter turns each engine's form into one form at its edge:
  - A load or check failure becomes a list of issues. Each issue has its path, line and column.
  - Evaluation failures become `EvalError` values.
  - Exceptions and panics stay for bugs in the host.
- `&&` and `||` absorb an error when the other operand decides the result, so `false && 1 / 0 == 1` is `false`
  (`gotchas.md`). An error can vanish inside a rule, so test the slots, not just the operators.
- Test it with one case per slot. The activation of that case makes the rule fail to evaluate. The case expects
  "unknown".

### Explanations

- For each evaluation, record these items:
  - The rule's path in its file.
  - The profile digest and the entry's source SHA-256.
  - The variables that it read.
  - The result or the error.

  If a record holds personal or secret data, record field paths, not whole records.
- The restricted cel-policy profile excludes `explanation`. Some readers need to know which choice of a rule list
  matched. In that case, make the output say it. Give each choice a distinct output, or an output type with a reason
  code.
- Show a user the rule's path and the reason, not the CEL source alone.

### No duplicated logic

- A rule lives in one place: in its rule file or in a named guard, never in both. Code that needs a CEL rule's answer
  calls the adapter. It does so also for speed, a fallback or a preview.
- The restricted profile has no `variables`. Two or more conditions can share a sub-expression, so each condition
  repeats it. Keep that repetition inside the rule file. Do not move it to a host-code copy.
- Values that code and rules both use come from the schema. Enum values are an example. Do not copy them as literals.
  The enum lint (G1) compares a rule's string literals with the schema's enum.

## Per language

| Language | Checker and evaluator | Reference |
| --- | --- | --- |
| Python | cel-expr-python checks standalone expressions at load and evaluates bundles | `business-rules-cel` `python.md` |
| Go | cel-go is the reference checker, the policy compiler and an evaluator | `business-rules-cel` `go.md` |
| Rust | cel-core evaluates reference-checked bundles. cel-cxx checks source only | `business-rules-cel` `rust.md` |
| TypeScript | @bufbuild/cel evaluates reference-checked bundles in the restricted profile | `business-rules-cel` `typescript.md` |

`business-rules-testing` holds the rule tests and the adapter tests. `business-rules-ci` holds the CI jobs.
