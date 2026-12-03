import { describe, expect, test } from "bun:test"
import { keptStages, serviceVersion, shouldRetryEnsure } from "./cli-version"

describe("cli-version", () => {
  test.each([
    ["beta", "initial", false, "0.0.0-beta-2", undefined],
    ["beta", "initial", true, "0.0.0-beta-2", "0.0.0-beta-2"],
    ["prod", "initial", true, "2.4.4-shuv.1", "2.4.4-shuv.1"],
    ["dev", "initial", false, "2.4.4-shuv.1", "2.4.4-shuv.1"],
    ["local", "initial", false, "local", "local"],
    ["prod", "reconnect", false, "2.4.4-shuv.1", undefined],
    ["prod", "initial", false, "0.0.0-dev-1", "0.0.0-dev-1"],
    ["prod", "initial", false, "local", "local"],
  ] as const)("%s %s (isolated=%s) with bundled %s requires %s", (channel, mode, isolated, version, expected) => {
    expect(serviceVersion({ channel, mode, isolated, version })).toBe(expected)
  })

  test.each([
    { bundled: "2.4.4-shuv.1", running: "2.4.4-shuv.1", accepted: true },
    { bundled: "2.4.4-shuv.1", running: "2.4.4-shuv.2", accepted: true },
    { bundled: "2.4.4-shuv.1", running: "2.4.4-shuv.10", accepted: true },
    { bundled: "2.4.4-shuv.10", running: "2.4.4-shuv.2", accepted: false },
    { bundled: "2.4.4-shuv.1", running: "2.4.5-shuv.1", accepted: true },
    { bundled: "2.4.4-shuv.1", running: "2.5.0-shuv.1", accepted: true },
    { bundled: "2.4.4-shuv.1", running: "2.4.4", accepted: true },
    { bundled: "2.4.4", running: "2.4.4-shuv.1", accepted: false },
    { bundled: "2.4.4-shuv.1", running: "2.4.3-shuv.1", accepted: false },
    { bundled: "2.4.4-shuv.1", running: "2.4.2-shuv.3", accepted: false },
    { bundled: "2.4.4-shuv.1", running: "0.0.0-dev-1", accepted: false },
    { bundled: "2.4.4-shuv.1", running: "local", accepted: false },
    { bundled: "2.4.4-shuv.1", running: "2.4.5-shuv.01", accepted: false },
    { bundled: "2.4.4-rc.1", running: "2.4.4-rc.1.fix", accepted: true },
    { bundled: "2.4.4-rc.1", running: "2.4.4-rc.fix", accepted: true },
    { bundled: "2.4.4-rc.1", running: "2.4.4-beta.1", accepted: false },
    { bundled: "2.4.4+desktop", running: "2.4.4+cli", accepted: true },
  ])("prod bundled $bundled accepts $running: $accepted", (input) => {
    const version = serviceVersion({ channel: "prod", mode: "initial", version: input.bundled })

    if (!(version instanceof Function)) throw new Error("Expected a production version predicate")

    expect(version(input.running)).toBe(input.accepted)
  })

  test.each([
    { bundled: "0.0.0-beta-2", running: "0.0.0-beta-1", expected: ["0.0.0-beta-2-arm64", "0.0.0-beta-1-arm64"] },
    { bundled: "0.0.0-beta-2", running: "0.0.0-beta-2", expected: ["0.0.0-beta-2-arm64"] },
    { bundled: "2.0.32", running: undefined, expected: ["2.0.32-arm64"] },
    { bundled: "2.4.4-shuv.1", running: "2.4.5-shuv.1", expected: ["2.4.4-shuv.1-arm64", "2.4.5-shuv.1-arm64"] },
  ])("keptStages($bundled, $running)", (input) => {
    expect(keptStages(input.bundled, input.running, "arm64")).toEqual(input.expected)
  })

  test.each([
    { version: undefined, message: "Background service failed to start", expected: true },
    { version: undefined, message: "Timed out waiting for the background service to start", expected: true },
    {
      version: undefined,
      message:
        "Background service uses an incompatible health protocol. Update this client or explicitly restart the service.",
      expected: false,
    },
    { version: "2.0.32", message: "Background service failed to start", expected: false },
  ])("shouldRetryEnsure($version, $message) -> $expected", (input) => {
    expect(shouldRetryEnsure(input.version, input.message)).toBe(input.expected)
  })

  test("does not retry a failed ensure with an exact version when production already has a minimum", () => {
    const version = serviceVersion({ channel: "prod", mode: "initial", version: "2.4.4-shuv.1" })
    expect(shouldRetryEnsure(version, "Background service failed to start")).toBe(false)
    expect(shouldRetryEnsure(version, "Timed out waiting for the background service to start")).toBe(false)
  })
})
