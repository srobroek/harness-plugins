# Tools

This reference lists the tools of the standard, as of 2026-11, and where each one runs. The versions and the
details of the Go tools are in [go.md](go.md). The `business-rules-ci` skill covers the CI jobs and the split between
a laptop and CI.

## TypeSpec compiler (`tsp`)

- **Role:** emits the published JSON Schema from the contract.
- **Runs:** wherever the contract standard runs it.
- **Limits:** see the `quality-code-design` skill's `contracts.md`.

## The project's generator

- **Role:** writes the `.proto` files and one profile manifest per scope. It also writes the `cel-expr` environment.
- **Runs:** locally after a schema change. CI checks drift.
- **Limits:** it refuses a scope that is not structural (G7).

## `buf`

- **Role:** compiles the generated `.proto` files to a FileDescriptorSet with `buf build --exclude-source-info`.
- **Runs:** with the generator.

## The reference checker

It is a small Go program over `cel.dev/cel-go` and its `policy` module.

- **Role:**
  - Verifies the descriptor-set bytes.
  - Checks every rule file.
  - Compiles rule lists.
  - Checks slot types.
  - Writes and verifies the bundle.
  - Reports the cost estimate.
- **Runs:** in CI, in a local recipe, and in the project's rules compile command for users.
- **Limits:** it is the checker of record. It builds its environment from the manifest and appends nothing.

## `cel.dev/cel-go/tools/compiler`

- **Role:** none.
- **Runs:** nowhere.
- **Limits:** it appends the latest `optional` and `bindings` extensions, so it cannot check against an exact
  profile.

## `cel-expr` CLI, `v0.4.0`

- **Role:** authoring. It offers `cel-expr eval -tests` with node and branch coverage, `compile` and `prompt`.
- **Runs:** locally while you write a rule, and in the CI `authoring-tests` job.
- **Limits:** the release has no `-format policy`, no `-proto_db` and no `conformance`. The CLI reads a JSON
  environment only. It writes no `CheckedExpr`, so it is never the checker.

## `cel-expr` MCP server (`cel-expr-mcp`, same release)

- **Role:** the agent tool for G8, in fixed-environment mode.
- **Runs:** in an agent session.
- **Limits:** do not use its `cel_create_environment` tool.

## `cosign` and `slsa-verifier`

- **Role:** verification of the `cel-expr` release's checksum, signature and provenance, ahead of the first run.
- **Runs:** in every CI install, and one time by hand.

## `mise`

- **Role:** pins the toolchain. The pins cover these tools:
  - Go, uv and Rust.
  - Node, buf and cosign.
  - slsa-verifier and just.
- **Runs:** everywhere.
- **Limits:** one updater owns the pins.

## `just`

- **Role:** one recipe per CI step, so a laptop and CI run the same commands.
- **Runs:** everywhere.

## The vendored skills

The skills are `business-rules-cel-authoring`, `business-rules-cel-debugging` and `business-rules-cel-testing`.

- **Role:** write, fix and cover one expression with `cel-expr`, against the generated environment.
- **Runs:** in an agent session.
- **Limits:** each one stops if no generated environment covers the scope (G8).

Engines are libraries, not tools. The per-language references list their packages and pins: [python.md](python.md),
[go.md](go.md), [rust.md](rust.md) and [typescript.md](typescript.md).
