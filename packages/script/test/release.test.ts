import { describe, expect, test } from "bun:test"
import { publishDispatch } from "../src/release.js"

describe("publishDispatch", () => {
  test("dispatches the fork's publish workflow from integration-v2 with its inputs", () => {
    expect(publishDispatch({ version: "2.5.0-shuv.1" })).toEqual([
      "workflow",
      "run",
      "publish.yml",
      "--repo",
      "shuv1337/shuvcode",
      "--ref",
      "integration-v2",
      "-f",
      "version=2.5.0-shuv.1",
      "-f",
      "channel=latest",
      "-f",
      "desktop=true",
    ])
    expect(publishDispatch({ version: "2.5.0-shuv.2", channel: "beta", desktop: false }).slice(-4)).toEqual([
      "-f",
      "channel=beta",
      "-f",
      "desktop=false",
    ])
  })

  test("refuses versions the fork must never publish", () => {
    expect(() => publishDispatch({ version: "2.5.0" })).toThrow("must be <upstream>-shuv.<n>")
    expect(() => publishDispatch({ version: "patch" })).toThrow("must be <upstream>-shuv.<n>")
    expect(() => publishDispatch({ version: "2.5.0-beta.1" })).toThrow("must be <upstream>-shuv.<n>")
    expect(() => publishDispatch({ version: "2.5.0", channel: "beta" })).toThrow("with a prerelease part")
    expect(() => publishDispatch({ version: "2.5.0-shuv.1", channel: " latest" })).toThrow(
      "must not have leading or trailing whitespace",
    )
  })
})
