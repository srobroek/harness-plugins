import { describe, expect, test } from "bun:test"
import {
  compareVersions,
  isDeprecatedSliceLabel,
  isReleaseLabel,
  labelProblem,
  readSlice,
  releaseVersion,
  sliceLabels,
  sliceNumber,
} from "./release-labels.ts"

describe("release label grammar", () => {
  test("reads slice numbers and versions", () => {
    expect(sliceNumber("rc.3")).toBe(3)
    expect(sliceNumber("rc.14")).toBe(14)
    expect(sliceNumber("rc.0")).toBeUndefined()
    expect(sliceNumber("rc3")).toBeUndefined()
    expect(releaseVersion("release:3.0.0")).toBe("3.0.0")
    expect(releaseVersion("release:backlog")).toBeUndefined()
    expect(releaseVersion("release:3.0")).toBeUndefined()
  })

  test("flags every deprecated spelling and nothing valid", () => {
    for (const label of ["rc1", "rc1-candidate", "post-rc1", "post-rc.2", "release:rc.1", "release:3.0.0-rc.1", "release-blocking", "rc.1-blocker"])
      expect(isDeprecatedSliceLabel(label)).toBe(true)
    for (const label of ["rc.1", "release:3.0.0", "release:backlog", "area:cli", "blocker-triage"])
      expect(isDeprecatedSliceLabel(label)).toBe(false)
    expect(isReleaseLabel("area:cli")).toBe(false)
    expect(isReleaseLabel("release:soon")).toBe(true)
  })

  test("treats every rc.* label as grammar and reports the malformed ones", () => {
    for (const label of ["rc.0", "rc.01", "rc.x", "rc."]) {
      expect(isReleaseLabel(label)).toBe(true)
      expect(readSlice([label, "release:1.0.0"]).problems).toContain(`malformed slice label ${label}`)
    }
    // A deprecated spelling is reported once, as deprecated.
    expect(readSlice(["rc.1-blocker"]).problems).toEqual(["deprecated label rc.1-blocker"])
    expect(isReleaseLabel("rcx")).toBe(false)
  })

  test("reads a sliced bead", () => {
    expect(readSlice(["area:cli", "rc.2", "release:3.0.0"])).toEqual({
      state: { kind: "sliced", slice: 2, release: "3.0.0" },
      problems: [],
    })
  })

  test("reads backlog alone and refuses it with a slice", () => {
    expect(readSlice(["release:backlog"])).toEqual({ state: { kind: "backlog" }, problems: [] })
    expect(readSlice(["release:backlog", "rc.1"]).problems).toEqual([
      "release:backlog stands alone, without rc.N or release:X.Y.Z",
    ])
  })

  test("reports unpaired, doubled and malformed labels", () => {
    expect(readSlice(["rc.2"]).problems).toEqual(["rc.2 needs a release:X.Y.Z label"])
    expect(readSlice(["release:3.0.0"]).problems).toEqual(["release:3.0.0 needs an rc.N label"])
    expect(readSlice(["rc.2", "rc.3", "release:3.0.0"]).problems).toEqual(["more than one slice label: rc.2, rc.3"])
    expect(readSlice(["release:soon"]).problems).toEqual(["malformed release label release:soon"])
    expect(readSlice(["rc1"]).problems).toEqual(["deprecated label rc1"])
    expect(readSlice([])).toEqual({ state: { kind: "none" }, problems: [] })
  })

  test("reads a cut bead", () => {
    expect(readSlice(["release:3.0.0"], true)).toEqual({ state: { kind: "cut", release: "3.0.0" }, problems: [] })
    expect(readSlice(["rc.2", "release:3.0.0"], true).problems).toEqual(["a cut bead carries no rc.N label"])
    expect(readSlice([], true).problems).toEqual(["a cut bead needs a release:X.Y.Z label"])
  })

  test("builds the label pair", () => {
    expect(sliceLabels(4, "3.0.0")).toEqual(["rc.4", "release:3.0.0"])
  })

  test("names a label's own grammar problem", () => {
    expect(labelProblem("rc1")).toBe("deprecated label rc1")
    expect(labelProblem("release:3.0")).toBe("malformed release label release:3.0")
    expect(labelProblem("rc.01")).toBe("malformed slice label rc.01")
    expect(labelProblem("release:1234567.0.0")).toBe("malformed release label release:1234567.0.0")
    expect(releaseVersion("release:999999.0.0")).toBe("999999.0.0")
    expect(labelProblem("rc.0")).toBe("malformed slice label rc.0")
    expect(labelProblem("rc.foo")).toBe("malformed slice label rc.foo")
    expect(labelProblem("rc.10000")).toBe("malformed slice label rc.10000")
    expect(labelProblem("rc.9007199254740993")).toBe("malformed slice label rc.9007199254740993")
    expect(sliceNumber("rc.9999")).toBe(9999)
    expect(labelProblem("rc.1-candidate")).toBe("deprecated label rc.1-candidate")
    expect(isReleaseLabel("rc.01")).toBe(true)
    expect(isReleaseLabel("rc.foo")).toBe(true)
    for (const label of ["rc.1", "release:3.0.0", "release:backlog", "area:cli"]) expect(labelProblem(label)).toBeUndefined()
  })

  test("orders versions numerically", () => {
    expect(compareVersions("1.10.0", "1.9.0")).toBeGreaterThan(0)
    expect(compareVersions("1.0.0", "2.0.0")).toBeLessThan(0)
    expect(compareVersions("3.1.4", "3.1.4")).toBe(0)
  })
})
