import { describe, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describeFormulaFailure, type FormulaFailure, installFormulas } from "./formulas.ts"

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

  test("refuses a symlinked or non-file destination formula, even with force", () => {
    const { root, repo, install } = fixture()
    try {
      const formulas = join(repo, ".beads", "formulas")
      mkdirSync(formulas, { recursive: true })
      writeFileSync(join(root, "real.toml"), "x\n")
      symlinkSync(join(root, "real.toml"), join(formulas, "alpha.formula.toml"))
      symlinkSync(join(root, "real.toml"), join(formulas, "mol-beta.formula.toml"))
      expect(install(true).failure).toEqual({ kind: "destination-symlink", paths: [join(formulas, "alpha.formula.toml")] })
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
      // `first` finds it per formula, as the ENOTDIR of the file below it, after that formula's source checks.
      const options = { workspace: repo, cwd: "/", names: NAMES, sourceDir: join(root, "shipped"), refusals: "first" as const }
      const dest = join(repo, ".beads", "formulas", "alpha.formula.toml")
      expect(installFormulas(options).failure).toEqual({ kind: "destination-unreadable", paths: [dest], code: "ENOTDIR" })
      symlinkSync(join(root, "shipped", "mol-beta.formula.toml"), join(root, "shipped", "linked.formula.toml"))
      const linked = installFormulas({ ...options, names: ["linked", ...NAMES] })
      expect(linked.failure).toEqual({ kind: "source-symlink", paths: [join(root, "shipped", "linked.formula.toml")] })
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

describe("installFormulas refusals", () => {
  function mixed(kinds: ["divergent" | "symlink" | "directory", "divergent" | "symlink" | "directory"]) {
    const { root, repo } = fixture()
    const formulas = join(repo, ".beads", "formulas")
    mkdirSync(formulas, { recursive: true })
    writeFileSync(join(root, "real.toml"), "x\n")
    const paths = NAMES.map((name) => join(formulas, `${name}.formula.toml`))
    kinds.forEach((kind, index) => {
      const path = paths[index] as string
      if (kind === "divergent") writeFileSync(path, "edited\n")
      else if (kind === "symlink") symlinkSync(join(root, "real.toml"), path)
      else mkdirSync(path)
    })
    const install = (refusals?: "unsafe-first" | "first" | "collect", force = false) =>
      installFormulas({ workspace: repo, cwd: "/", names: NAMES, sourceDir: join(root, "shipped"), force, ...(refusals ? { refusals } : {}) })
    return { root, paths, install }
  }

  test("unsafe-first (the default) names the first unsafe destination alone, and an unsafe one beats an earlier divergent one", () => {
    const { root, paths, install } = mixed(["symlink", "directory"])
    try {
      expect(install().failure).toEqual({ kind: "destination-symlink", paths: [paths[0] as string] })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
    const second = mixed(["divergent", "symlink"])
    try {
      expect(second.install().failure).toEqual({ kind: "destination-symlink", paths: [second.paths[1] as string] })
    } finally {
      rmSync(second.root, { recursive: true, force: true })
    }
  })

  test("first stops at the first refusal of any kind unless force replaces a divergent copy", () => {
    const divergentFirst = mixed(["divergent", "symlink"])
    try {
      expect(divergentFirst.install("first").failure).toEqual({ kind: "divergent", paths: [divergentFirst.paths[0] as string] })
      expect(divergentFirst.install("first", true).failure).toEqual({ kind: "destination-symlink", paths: [divergentFirst.paths[1] as string] })
    } finally {
      rmSync(divergentFirst.root, { recursive: true, force: true })
    }
    const directoryFirst = mixed(["directory", "symlink"])
    try {
      expect(directoryFirst.install("first").failure).toEqual({ kind: "destination-not-file", paths: [directoryFirst.paths[0] as string] })
    } finally {
      rmSync(directoryFirst.root, { recursive: true, force: true })
    }
  })

  test("collect lists every unsafe destination with its own reason, ahead of a divergent one", () => {
    const both = mixed(["symlink", "directory"])
    try {
      expect(both.install("collect").failure).toEqual({
        kind: "destinations-unsafe",
        paths: both.paths,
        reasons: ["destination-symlink", "destination-not-file"],
      })
      expect(both.install("collect").text).toBe(`refusing non-file formula destination: ${both.paths.join(", ")}`)
    } finally {
      rmSync(both.root, { recursive: true, force: true })
    }
    const divergent = mixed(["divergent", "directory"])
    try {
      expect(divergent.install("collect", true).failure).toEqual({
        kind: "destinations-unsafe",
        paths: [divergent.paths[1] as string],
        reasons: ["destination-not-file"],
      })
    } finally {
      rmSync(divergent.root, { recursive: true, force: true })
    }
  })
})

describe("installFormulas with .beads a regular file", () => {
  test("returns a structured failure instead of throwing ENOTDIR", () => {
    const { root, repo, install } = fixture()
    try {
      writeFileSync(join(repo, ".beads"), "not a directory\n")
      expect(install().failure).toEqual({ kind: "no-workspace", paths: [repo] })
      const bare = installFormulas({ workspace: repo, cwd: "/", names: NAMES, sourceDir: join(root, "shipped"), requireWorkspace: false })
      expect(bare.failure).toEqual({ kind: "destination-not-directory", paths: [join(repo, ".beads", "formulas")] })
      expect(readFileSync(join(repo, ".beads"), "utf8")).toBe("not a directory\n")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("installFormulas with the workspace root a regular file", () => {
  test("returns a structured failure in both workspace modes", () => {
    const root = mkdtempSync(join(tmpdir(), "lib-formulas-"))
    try {
      mkdirSync(join(root, "shipped"))
      for (const name of NAMES) writeFileSync(join(root, "shipped", `${name}.formula.toml`), "x\n")
      const file = join(root, "workspace")
      writeFileSync(file, "not a directory\n")
      const options = { workspace: file, cwd: "/", names: NAMES, sourceDir: join(root, "shipped") }
      expect(installFormulas(options).failure).toEqual({ kind: "no-workspace", paths: [file] })
      expect(installFormulas({ ...options, requireWorkspace: false }).failure).toEqual({
        kind: "destination-not-directory",
        paths: [join(file, ".beads", "formulas")],
      })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("installFormulas first-refusal order", () => {
  test("a symlinked destination is reported before a missing source, as speckit-beads did", () => {
    const { root, repo } = fixture()
    try {
      const formulas = join(repo, ".beads", "formulas")
      mkdirSync(formulas, { recursive: true })
      writeFileSync(join(root, "real.toml"), "x\n")
      const link = join(formulas, "alpha.formula.toml")
      symlinkSync(join(root, "real.toml"), link)
      rmSync(join(root, "shipped", "alpha.formula.toml"))
      const options = { workspace: repo, cwd: "/", names: NAMES, sourceDir: join(root, "shipped") }
      expect(installFormulas({ ...options, refusals: "first" }).failure).toEqual({ kind: "destination-symlink", paths: [link] })
      expect(installFormulas(options).failure).toEqual({ kind: "source-missing", paths: [join(root, "shipped", "alpha.formula.toml")] })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test.skipIf(process.getuid?.() === 0)("a shipped directory that cannot be searched stops first mode before a symlinked destination", () => {
    const { root, repo } = fixture()
    const shipped = join(root, "shipped")
    try {
      const formulas = join(repo, ".beads", "formulas")
      mkdirSync(formulas, { recursive: true })
      writeFileSync(join(root, "real.toml"), "x\n")
      symlinkSync(join(root, "real.toml"), join(formulas, "alpha.formula.toml"))
      chmodSync(shipped, 0)
      const result = installFormulas({ workspace: repo, cwd: "/", names: NAMES, sourceDir: shipped, refusals: "first" })
      expect(result.failure).toEqual({ kind: "source-unreadable", paths: [join(shipped, "alpha.formula.toml")], code: "EACCES" })
    } finally {
      chmodSync(shipped, 0o755) // check-test-executables: directory permission, not a script
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("installFormulas with the shipped directory a regular file", () => {
  test("refuses with the ENOTDIR code and the shipped path in every mode", () => {
    const { root, repo } = fixture()
    try {
      const shipped = join(root, "shipped")
      rmSync(shipped, { recursive: true })
      writeFileSync(shipped, "not a directory\n")
      mkdirSync(join(repo, ".beads"), { recursive: true })
      const options = { workspace: repo, cwd: "/", names: NAMES, sourceDir: shipped }
      const failure: FormulaFailure = { kind: "source-unreadable", paths: [join(shipped, "alpha.formula.toml")], code: "ENOTDIR" }
      for (const refusals of ["unsafe-first", "first", "collect"] as const) expect(installFormulas({ ...options, refusals }).failure).toEqual(failure)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("installFormulas with a formulas directory that cannot be searched", () => {
  test.skipIf(process.getuid?.() === 0)("a missing shipped formula is still a source-missing refusal in the default and collect modes", () => {
    const { root, repo } = fixture()
    const formulas = join(repo, ".beads", "formulas")
    try {
      mkdirSync(formulas, { recursive: true })
      const missing = join(root, "shipped", "alpha.formula.toml")
      rmSync(missing)
      chmodSync(formulas, 0)
      const options = { workspace: repo, cwd: "/", names: NAMES, sourceDir: join(root, "shipped") }
      expect(installFormulas(options).failure).toEqual({ kind: "source-missing", paths: [missing] })
      expect(installFormulas({ ...options, refusals: "collect" }).failure).toEqual({ kind: "source-missing", paths: [missing] })
    } finally {
      chmodSync(formulas, 0o755) // check-test-executables: directory permission, not a script
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("installFormulas never throws on filesystem state", () => {
  const notRoot = process.getuid?.() === 0

  test.skipIf(notRoot)("a preflighted source that is missing is reported before any destination is looked at, in every mode", () => {
    const { root, repo } = fixture()
    const formulas = join(repo, ".beads", "formulas")
    try {
      mkdirSync(formulas, { recursive: true })
      const missing = join(root, "shipped", "mol-beta.formula.toml")
      rmSync(missing)
      chmodSync(formulas, 0)
      const options = { workspace: repo, cwd: "/", names: NAMES, sourceDir: join(root, "shipped"), sourcePreflight: ["mol-beta"] }
      for (const refusals of ["unsafe-first", "first", "collect"] as const)
        expect(installFormulas({ ...options, refusals }).failure).toEqual({ kind: "source-missing", paths: [missing] })
    } finally {
      chmodSync(formulas, 0o755) // check-test-executables: directory permission, not a script
      rmSync(root, { recursive: true, force: true })
    }
  })

  test.skipIf(notRoot)("an unsearchable formulas directory is a destination-unreadable refusal in every mode", () => {
    const { root, repo } = fixture()
    const formulas = join(repo, ".beads", "formulas")
    try {
      mkdirSync(formulas, { recursive: true })
      chmodSync(formulas, 0)
      const options = { workspace: repo, cwd: "/", names: NAMES, sourceDir: join(root, "shipped") }
      const alpha = join(formulas, "alpha.formula.toml")
      for (const refusals of ["unsafe-first", "first", "collect"] as const) {
        const result = installFormulas({ ...options, refusals })
        expect(result.failure).toEqual({ kind: "destination-unreadable", paths: [alpha], code: "EACCES" })
        expect(result.text).toBe(`cannot read formula destination (EACCES): ${alpha}`)
      }
    } finally {
      chmodSync(formulas, 0o755) // check-test-executables: directory permission, not a script
      rmSync(root, { recursive: true, force: true })
    }
  })

  test.skipIf(notRoot)("an unreadable destination file is a destination-unreadable refusal in every mode", () => {
    const { root, repo } = fixture()
    const formulas = join(repo, ".beads", "formulas")
    try {
      mkdirSync(formulas, { recursive: true })
      const alpha = join(formulas, "alpha.formula.toml")
      writeFileSync(alpha, "formula = \"alpha\"\n")
      chmodSync(alpha, 0)
      const options = { workspace: repo, cwd: "/", names: NAMES, sourceDir: join(root, "shipped") }
      for (const refusals of ["unsafe-first", "first", "collect"] as const)
        expect(installFormulas({ ...options, refusals }).failure).toEqual({ kind: "destination-unreadable", paths: [alpha], code: "EACCES" })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test.skipIf(notRoot)("an unwritable formulas directory is a destination-unwritable refusal", () => {
    const { root, repo } = fixture()
    const formulas = join(repo, ".beads", "formulas")
    try {
      mkdirSync(formulas, { recursive: true })
      chmodSync(formulas, 0o555) // check-test-executables: directory permission, not a script
      const result = installFormulas({ workspace: repo, cwd: "/", names: NAMES, sourceDir: join(root, "shipped") })
      expect(result.failure).toEqual({ kind: "destination-unwritable", paths: [join(formulas, "alpha.formula.toml")], code: "EACCES", copied: [] })
    } finally {
      chmodSync(formulas, 0o755) // check-test-executables: directory permission, not a script
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("a symlink loop in the destination is a refusal, not a throw", () => {
    const { root, repo } = fixture()
    const formulas = join(repo, ".beads", "formulas")
    try {
      mkdirSync(formulas, { recursive: true })
      symlinkSync(join(formulas, "alpha.formula.toml"), join(formulas, "alpha.formula.toml"))
      const result = installFormulas({ workspace: repo, cwd: "/", names: NAMES, sourceDir: join(root, "shipped") })
      expect(result.ok).toBe(false)
      expect(result.failure).toMatchObject({ kind: "destination-symlink" })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("installFormulas when a copy fails partway", () => {
  test.skipIf(process.getuid?.() === 0)("reports the formulas already copied and names the file that failed", () => {
    const { root, repo } = fixture()
    const formulas = join(repo, ".beads", "formulas")
    try {
      mkdirSync(formulas, { recursive: true })
      const beta = join(formulas, "mol-beta.formula.toml")
      writeFileSync(beta, "edited\n")
      chmodSync(beta, 0o444)
      const result = installFormulas({ workspace: repo, cwd: "/", names: NAMES, sourceDir: join(root, "shipped"), force: true })
      expect(result.ok).toBe(false)
      expect(result.failure).toEqual({ kind: "destination-unwritable", paths: [beta], code: "EACCES", copied: ["alpha"] })
      expect(result.copied).toEqual(["alpha"])
      expect(result.text).toBe(`cannot write formula destination (EACCES): ${beta}; already copied: alpha`)
      expect(readFileSync(join(formulas, "alpha.formula.toml"), "utf8")).toBe("formula = \"alpha\"\n")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("installFormulas with lazy names and a source preflight", () => {
  test("lists the names only for a usable workspace, and checks the preflight sources first", () => {
    const { root, repo } = fixture()
    try {
      let listed = 0
      const names = () => {
        listed += 1
        return NAMES
      }
      const options = { workspace: repo, cwd: "/", names, sourceDir: join(root, "shipped"), sourcePreflight: ["mol-beta"] }
      expect(installFormulas(options).failure).toMatchObject({ kind: "no-workspace" })
      expect(listed).toBe(0)
      mkdirSync(join(repo, ".beads"))
      rmSync(join(root, "shipped", "mol-beta.formula.toml"))
      expect(installFormulas(options).failure).toEqual({ kind: "source-missing", paths: [join(root, "shipped", "mol-beta.formula.toml")] })
      expect(listed).toBe(0)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test.skipIf(process.getuid?.() === 0)("a shipped directory that cannot be listed is a source-unreadable refusal", () => {
    const { root, repo } = fixture()
    try {
      mkdirSync(join(repo, ".beads"))
      const names = () => readdirSync(join(root, "nowhere"))
      const result = installFormulas({ workspace: repo, cwd: "/", names, sourceDir: join(root, "shipped") })
      expect(result.failure).toEqual({ kind: "source-unreadable", paths: [join(root, "shipped")], code: "ENOENT" })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
