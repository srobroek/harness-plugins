import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describeFormulaFailure, installFormulas } from "./formulas.ts"

const NAMES = ["alpha", "mol-beta"] as const

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "lib-formulas-"))
  const sourceDir = join(root, "shipped")
  const repo = join(root, "repo")
  mkdirSync(sourceDir)
  mkdirSync(repo)
  for (const name of NAMES) writeFileSync(join(sourceDir, `${name}.formula.toml`), `formula = "${name}"\n`)
  return { root, repo, install: (force = false) => installFormulas({ workspace: repo, cwd: "/", names: NAMES, sourceDir, force }) }
}

describe("installFormulas", () => {
  test("copies every formula once, then reports them unchanged; a relative workspace resolves against cwd", () => {
    const { root, repo, install } = fixture()
    try {
      mkdirSync(join(repo, ".beads"))
      const first = install()
      expect(first).toMatchObject({ ok: true, copied: [...NAMES], unchanged: [], destination: join(repo, ".beads", "formulas") })
      expect(readdirSync(join(repo, ".beads", "formulas")).sort()).toEqual(NAMES.map((name) => `${name}.formula.toml`))
      const second = installFormulas({ workspace: "repo", cwd: root, names: NAMES, sourceDir: join(root, "shipped") })
      expect(second).toMatchObject({ ok: true, copied: [], unchanged: [...NAMES] })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("refuses a workspace without .beads, and a divergent copy unless force", () => {
    const { root, repo, install } = fixture()
    try {
      expect(install()).toMatchObject({ ok: false })
      mkdirSync(join(repo, ".beads", "formulas"), { recursive: true })
      const local = join(repo, ".beads", "formulas", "alpha.formula.toml")
      writeFileSync(local, "formula = \"local\"\n")
      const refused = install()
      expect(refused.ok).toBe(false)
      expect(refused.text).toContain(local)
      expect(readFileSync(local, "utf8")).toBe("formula = \"local\"\n")
      expect(readdirSync(join(repo, ".beads", "formulas"))).toEqual(["alpha.formula.toml"])
      expect(install(true)).toMatchObject({ ok: true, copied: [...NAMES] })
      expect(readFileSync(local, "utf8")).toBe("formula = \"alpha\"\n")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("refuses a symlinked formulas directory and a missing shipped formula", () => {
    const { root, repo, install } = fixture()
    try {
      mkdirSync(join(repo, ".beads"))
      mkdirSync(join(root, "elsewhere"))
      symlinkSync(join(root, "elsewhere"), join(repo, ".beads", "formulas"))
      expect(install()).toMatchObject({ ok: false })
      expect(readdirSync(join(root, "elsewhere"))).toEqual([])
      rmSync(join(repo, ".beads", "formulas"))
      rmSync(join(root, "shipped", "mol-beta.formula.toml"))
      expect(install().text).toContain("shipped formula missing")
      expect(readdirSync(join(repo, ".beads"))).toEqual([])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("installFormulas failures and options", () => {
  test("names the failure kind and the paths, and words it with describeFormulaFailure", () => {
    const { root, repo, install } = fixture()
    try {
      const missing = install()
      expect(missing.failure).toEqual({ kind: "no-workspace", paths: [repo] })
      expect(missing.text).toBe(describeFormulaFailure({ kind: "no-workspace", paths: [repo] }))
      mkdirSync(join(repo, ".beads", "formulas"), { recursive: true })
      const local = join(repo, ".beads", "formulas", "alpha.formula.toml")
      writeFileSync(local, "local\n")
      expect(install().failure).toEqual({ kind: "divergent", paths: [local] })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("refuses a symlinked .beads and a symlinked shipped formula", () => {
    const { root, repo, install } = fixture()
    try {
      mkdirSync(join(root, "elsewhere", "formulas"), { recursive: true })
      symlinkSync(join(root, "elsewhere"), join(repo, ".beads"))
      expect(install().failure).toEqual({ kind: "symlinked-directory", paths: [join(repo, ".beads")] })
      rmSync(join(repo, ".beads"))
      mkdirSync(join(repo, ".beads"))
      const shipped = join(root, "shipped", "alpha.formula.toml")
      writeFileSync(join(root, "real.toml"), "x\n")
      rmSync(shipped)
      symlinkSync(join(root, "real.toml"), shipped)
      expect(install().failure).toEqual({ kind: "source-symlink", paths: [shipped] })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("refuses a symlinked or non-file destination formula, all of them at once, even with force", () => {
    const { root, repo, install } = fixture()
    try {
      const formulas = join(repo, ".beads", "formulas")
      mkdirSync(formulas, { recursive: true })
      writeFileSync(join(root, "real.toml"), "x\n")
      symlinkSync(join(root, "real.toml"), join(formulas, "alpha.formula.toml"))
      symlinkSync(join(root, "real.toml"), join(formulas, "mol-beta.formula.toml"))
      expect(install(true).failure).toEqual({
        kind: "destination-symlink",
        paths: [join(formulas, "alpha.formula.toml"), join(formulas, "mol-beta.formula.toml")],
      })
      rmSync(join(formulas, "alpha.formula.toml"))
      mkdirSync(join(formulas, "alpha.formula.toml"))
      expect(install(true).failure).toMatchObject({ kind: "destination-not-file" })
      expect(readFileSync(join(root, "real.toml"), "utf8")).toBe("x\n")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("refuses a formulas path that is a file", () => {
    const { root, repo, install } = fixture()
    try {
      mkdirSync(join(repo, ".beads"))
      writeFileSync(join(repo, ".beads", "formulas"), "x")
      expect(install().failure).toEqual({ kind: "destination-not-directory", paths: [join(repo, ".beads", "formulas")] })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("requireWorkspace false creates .beads/formulas in a bare directory", () => {
    const { root, repo } = fixture()
    try {
      const result = installFormulas({ workspace: repo, cwd: "/", names: NAMES, sourceDir: join(root, "shipped"), requireWorkspace: false })
      expect(result).toMatchObject({ ok: true, copied: [...NAMES] })
      expect(readdirSync(join(repo, ".beads", "formulas")).sort()).toEqual(NAMES.map((name) => `${name}.formula.toml`))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
