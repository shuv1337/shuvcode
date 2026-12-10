import { describe, expect, test } from "bun:test"
import { assertNewerThanLatest, NotNewerError, publishDispatch } from "../src/release.js"

describe("publishDispatch", () => {
  test("dispatches the fork's publish workflow from integration-v2 with its inputs", () => {
    expect(publishDispatch({ version: "2.5.0-shuv.1" })).toEqual({
      channel: "latest",
      args: [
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
      ],
    })
    expect(publishDispatch({ version: "2.5.0-shuv.2", channel: "beta", desktop: false }).args.slice(-4)).toEqual([
      "-f",
      "channel=beta",
      "-f",
      "desktop=false",
    ])
  })

  test("takes a channel's preview builds on that channel only", () => {
    expect(publishDispatch({ version: "0.0.0-beta-42", channel: "beta" }).channel).toBe("beta")
    expect(publishDispatch({ version: "0.0.0-beta-42.2", channel: "beta" }).channel).toBe("beta")
    expect(publishDispatch({ version: "0.0.0-feature-x-7", channel: "feature/x" }).channel).toBe("feature/x")
    expect(() => publishDispatch({ version: "0.0.0-beta-42", channel: "dev" })).toThrow("0.0.0-dev-<build>")
    expect(() => publishDispatch({ version: "0.0.0-latest-42" })).toThrow("must be <upstream>-shuv.<n>")
  })

  test("refuses versions the fork must never publish", () => {
    for (const version of ["2.5.0", "patch", "2.5.0-beta.1", "2.5.0-shuv", "2.5.0-shuv.1.2", "2.5.0-shuv.01"])
      expect(() => publishDispatch({ version })).toThrow("must be <upstream>-shuv.<n>")
    expect(() => publishDispatch({ version: "2.5.0-beta.1", channel: "beta" })).toThrow(
      "must be <upstream>-shuv.<n> or 0.0.0-beta-<build>",
    )
  })

  test("dispatches only the canonical version it was given", () => {
    for (const version of ["v2.5.0-shuv.1", " 2.5.0-shuv.1", "2.5.0-shuv.1\n", "=2.5.0-shuv.1"])
      expect(() => publishDispatch({ version })).toThrow("must be <upstream>-shuv.<n>")
  })

  test("defaults to latest only when no channel is given", () => {
    expect(() => publishDispatch({ version: "2.5.0-shuv.1", channel: "" })).toThrow("must not be empty")
    for (const channel of ["1", "2.x", "2.5.0"])
      expect(() => publishDispatch({ version: "2.5.0-shuv.1", channel })).toThrow("not a version range")
    expect(publishDispatch({ version: "2.5.0-shuv.1", channel: "beta" }).channel).toBe("beta")
    expect(() => publishDispatch({ version: "2.5.0-shuv.1", channel: " latest" })).toThrow(
      "must not have leading or trailing whitespace",
    )
  })
})

describe("assertNewerThanLatest", () => {
  const registry = (status: number, body?: unknown): typeof fetch =>
    Object.assign(
      async (input: string | URL | Request) => {
        expect(String(input)).toBe("https://registry.npmjs.org/shuvcode/latest")
        return Response.json(body ?? {}, { status })
      },
      { preconnect: fetch.preconnect },
    )

  test("accepts a version above npm's latest, or any version before the first publish", async () => {
    await assertNewerThanLatest("2.5.0-shuv.2", registry(200, { version: "2.5.0-shuv.1" }))
    await assertNewerThanLatest("2.5.1-shuv.1", registry(200, { version: "2.5.0-shuv.9" }))
    await assertNewerThanLatest("2.5.0-shuv.1", registry(404))
  })

  test("refuses a version that is not above npm's latest", async () => {
    for (const version of ["2.5.0-shuv.1", "2.4.9-shuv.3"]) {
      const error = await assertNewerThanLatest(version, registry(200, { version: "2.5.0-shuv.1" })).catch((e) => e)
      expect(error).toBeInstanceOf(NotNewerError)
      expect(error.message).toBe(`${version} is not newer than shuvcode@latest (2.5.0-shuv.1)`)
    }
  })

  test("fails, not as not-newer, when the registry can't be read", async () => {
    for (const fetch of [registry(500), registry(200, { name: "shuvcode" })]) {
      const error = await assertNewerThanLatest("2.5.0-shuv.1", fetch).catch((e) => e)
      expect(error).toBeInstanceOf(Error)
      expect(error).not.toBeInstanceOf(NotNewerError)
    }
  })
})
