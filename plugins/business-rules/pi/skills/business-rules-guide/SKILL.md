---
name: business-rules-guide
description: "Use for business rules, policies, guards, validation rules or config expressions: where logic lives and which engine."
---

# Business rules guide

A business rule is a condition or a choice that code applies to a record. These are examples:

- A guard on a state transition.
- A policy.
- A validation rule.
- A price or a route.
- An expression that a config file holds.

Decide first where the rule lives. Then load the skill for that place.

Load the matching skill below with the skill tool, by id, in this same turn. Load every other row that the task spans.
Answer from the loaded skill, not from this list.

- Coding a named guard, a rule table that code reads, or the adapter around a rule engine: load `business-rules-code`.
  It covers checking before use, errors and explanations. It also covers one rule in one place.
- Adopting CEL in a project: load `business-rules-cel`. It covers the type pipeline from TypeSpec, structural scopes and
  presence. It also covers rule formats, CheckedExpr bundles and cel-policy. It also covers tools and the CEL package
  for a language.
- Writing or reviewing rule tests: load `business-rules-testing`. It covers case tables and the supported-profile suite
  per engine. It also covers presence and wrong-field cases. It also covers bundle and effective-environment cases.
- Setting up CI for rules: load `business-rules-ci`. It covers environment drift, the reference checker and bundle
  digests. It also covers per-engine suites and engine pins. It also covers what runs locally and what runs in CI.
- Writing or changing one CEL expression or `.celpolicy` against the generated environment: load
  `business-rules-cel-authoring`.
- A CEL expression fails to compile or to evaluate: load `business-rules-cel-debugging`.
- Raising one expression's node and branch coverage with the `cel-expr` CLI: load `business-rules-cel-testing`.

## Where business logic lives

A rule can live in four places. They run from the cheapest to change with a code review to the cheapest to change
without a release.

### Inline host code

- **What it is:** a condition at its one call site.
- **Fit:** the rule runs at one call site, and a name would add nothing.

### Named guard

- **What it is:** a pure function with a domain name, such as `can_close_order(order)`. It returns the decision and its
  reason.
- **Fit:** your own team writes and changes the rule. It ships with the code and reads in-process types.
  A name also fits when two or more call sites need the rule, or when an audit needs its name.

### Data-driven rule

- **What it is:** the rule's values or conditions are data. A parameter table that code reads is one form. Another form is an expression in a config file. An engine checks it. Then the engine evaluates it.
- **Fit:** one of the signs below holds.

### Policy engine

- **What it is:** a separate engine, often a service, that answers a request with a decision. Examples are OPA with
  Rego, and Cedar.
- **Fit:** you need authorization or admission across many services, and the engine's language already fits the
  question (see Choose an engine).

These kinds of rule belong in none of these places:

- **A rule that only constrains a record's shape.** Examples are required fields, ranges and patterns, or a closed
  set of values. Put it in the contract's JSON Schema, authored in TypeSpec (the `quality-code-design` skill's
  `contracts.md`).
- **A rule that needs I/O, state or side effects.** Also excluded is a loop over data without a size limit. Such a rule
  is a program, so write it as host code.

A rule becomes data in stages. The second stage applies only if the first is not enough:

1. **Values as data.** Move thresholds and rates into a file. Move lists and mappings there too. Validate that file against a JSON
   Schema. The logic stays in a named guard that reads the file. This needs no expression language.
2. **Conditions as data.** When the conditions themselves change outside the code, they become expressions. Before an
   expression runs, check it against the published types. Use CEL, under the `business-rules-cel` standard.

## Signs that logic must become data

- People other than the code's authors write or change the rule. Examples are users and operators, or analysts and
  policy providers.
- The rule changes on another schedule than the code, and each change waits for a release.
- Each tenant or customer has its own variant. So does each region or project. The variants are branches on a
  configuration value.
- An `if`/`elif` chain or a `switch` grows by one branch per case, and every branch has the same shape.
- Someone must list, review and version the rule apart from the code. Someone must also explain it. The reason can be
  an audit, or a user who asks why.
- One rule must give the same answer in two languages or processes. Prefer one evaluator whose result the other side
  shows, such as a UI that shows the server's result. A second engine makes sense only if the second side must decide by itself.

Signs that it must stay code:

- One author team owns the rule, and it runs in one runtime. A change to it is a code change with a review. A typo fails the
  build.
- The rule reads in-process types that are not published.
- The rule needs I/O, state or an unbounded loop.
- The rule changes rarely, and only together with the code around it.

Rules as data have a cost. The cost is a schema and a generator. It is also a checker, a test suite on each engine,
and a CI job. The `business-rules-cel`, `business-rules-testing` and `business-rules-ci` skills describe each part.
The cost is worth it when a sign above holds.

## Choose an engine

The rows other than CEL and plain code come from each project's upstream docs, read in 2026-11. No spike measured them.
The CEL row rests on two sources, both from 2026-11: an engine spike, and a review of how Kubernetes uses CEL. The
`business-rules-cel` standard has that evidence.

### Plain code: a named guard

- **Fit:** your own team writes the rules (see "Where business logic lives").
- This is the default if no sign above holds.

### CEL

- **Fit:** conditions are data. The checker checks them against the published types before they run. The rules can run
  in more than one language.
- This is the default for conditions as data.
- **Source:** <https://cel.dev/>, <https://github.com/google/cel-spec>

### Rego (Open Policy Agent)

- **Fit:** the organization already runs OPA for policy across services, over JSON input.
- **Not the default for business rules, because:** its type checking of schemas supports only part of JSON Schema. The docs
  list these as not supported:
  - Additional properties.
  - Pattern properties.
  - Additional items.
  - `contains`.
  - `oneOf`.
  - `not`.
  - `enum`.
  - `if`/`then`/`else`.

  The command ignores a schema that a reference gives, unless the command passes `--schema`.
- **Source:** <https://www.openpolicyagent.org/docs/policy-language> (Schema annotations, Limitations)

### Cedar

- **Fit:** you need authorization, in the form: may this principal take this action on this resource, in this context.
- **Not the default for business rules, because:** each policy permits or forbids a request, and the answer is Allow or
  Deny. A business rule that returns a value does not fit. Examples of such values are a route and a list of checks.
- **Source:** <https://docs.cedarpolicy.com/>, <https://docs.cedarpolicy.com/policies/syntax-policy.html>

### JSONata

- **Fit:** you query or transform JSON documents.
- **Not the default for business rules, because:** it has no static type check against a schema. A path to a field that
  does not exist returns nothing, and the docs say no error occurs.
- **Source:** <https://docs.jsonata.org/overview>, <https://docs.jsonata.org/simple>

### JSON Logic

- **Fit:** you need small rules serialized as JSON, shared between a front end and a back end, with no type
  check.
- **Not the default for business rules, because:** the rules are JSON trees that read data at run time. They have no
  type declarations and no checker. `var` takes a default for a missing field, and `==` coerces types (`1 == "1"`).
- **Source:** <https://jsonlogic.com/>, <https://jsonlogic.com/operations.html>

### expr-lang (Expr)

- **Fit:** you need dynamic configuration in a Go service, typed by Go types.
- **Not the default for business rules, because:** it is an expression language for Go. Its types come from the Go
  types of the environment. The project has no engine in another language.
- **Source:** <https://expr-lang.org/docs/getting-started>, <https://github.com/expr-lang/expr>

### Starlark

- **Fit:** configuration needs a small program, as in Bazel.
- **Not the default for business rules, because:** it is a full language, a dialect of Python for configuration. It
  has statements, functions and loops. Its spec declares no types for inputs, so it has no typed expression checking.
  Execution is finite, but the spec gives no cost estimate, which makes it hard to bound.
- **Source:** <https://github.com/bazelbuild/starlark/blob/master/spec.md>

CEL's type checker checks a rule against declared types before the rule runs. CEL has engines for Go and C++. It also
has engines for Rust and TypeScript. Python uses the C++ engine. A checked rule, a `CheckedExpr`, moves between the engines as a protobuf
message.

CEL is not Turing complete. cel-go gives a static cost estimate. Kubernetes uses CEL for CRD validation
rules and admission policies.

## The worked example

The examples in these skills, such as `decision.status` and `part.mass_target`, come from benchhand's design record
0020, "The CEL rule pipeline". It applies the full standard as follows:

- The host is Python. cel-expr-python checks the standalone expressions at load and evaluates every rule.
- A pinned cel-go tool compiles the rule lists in CI and in a `rules compile` command for users.
- The UI shows the results that the server computed. There is no browser evaluator and no TypeScript engine.

A project takes the layers it needs. It drops the parts for engines it does not run.
