import { describe, expect, test } from "bun:test"
import { isDeprecatedSliceLabel, isReleaseLabel, readSlice, releaseVersion, sliceLabels, sliceNumber } from "./release-labels.ts"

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
})
