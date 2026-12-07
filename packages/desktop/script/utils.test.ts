import { afterAll, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { CLI_NAME, cliResource, cliVersionPath } from "../src/main/identity"
import {
  copyBuiltCliToResources,
  extractBinaryChannel,
  getCurrentCli,
  parsePreviewChannel,
  readBinaryChannel,
  resolveLinuxTargets,
  validateBundledCliPackage,
} from "./utils"

const base = await mkdtemp(path.join(tmpdir(), "desktop-utils-"))

const cli = getCurrentCli()

afterAll(() => rm(base, { recursive: true, force: true }))

const binaryName = cli.os === "win32" ? `${CLI_NAME}.exe` : CLI_NAME

async function fixtureWithManifest(manifest: string, binary = "", name = cli.package) {
  const parent = await mkdtemp(path.join(base, `${randomUUID()}-`))
  const directory = path.join(parent, name)
  const binaryPath = path.join(directory, "bin", binaryName)
  await mkdir(path.dirname(binaryPath), { recursive: true })
  await Bun.write(binaryPath, binary)
  await Bun.write(path.join(directory, "package.json"), manifest)

  return { parent, directory, binaryPath }
}

async function fixture(version: string, channel?: string, binary = "", name = cli.package) {
  return fixtureWithManifest(JSON.stringify({ version, channel }), binary, name)
}

test.each([
  ["local", "local"],
  ["0.0.0-dev-123", "dev"],
  ["0.0.0-integration-v2-123", "integration-v2"],
  ["0.0.0-feat/foo-12.3", "feat/foo"],
  ["2.4.5-shuv.1", undefined],
  ["0.0.0-dev", undefined],
] as const)("parsePreviewChannel reads %s", (version, expected) => {
  expect(parsePreviewChannel(version)).toBe(expected)
})

test.each([
  ["--user-agent=opencode/dev/2.4.5-shuv.1/cli", "2.4.5-shuv.1", "dev"],
  ["--user-agent=opencode/feat/foo/2.4.5-shuv.1/cli", "2.4.5-shuv.1", "feat/foo"],
  ["--user-agent=opencode//2.4.5-shuv.1/cli", "2.4.5-shuv.1", undefined],
  ["--user-agent=opencode/dev 2/2.4.5-shuv.1/cli", "2.4.5-shuv.1", undefined],
  ["--user-agent=opencode/dev\u00002/2.4.5-shuv.1/cli", "2.4.5-shuv.1", undefined],
  ["/2.4.5-shuv.1/cli", "2.4.5-shuv.1", undefined],
  ["/2.4.5-shuv.1/cli trailing", "2.4.5-shuv.1", undefined],
  ["no channel here", "2.4.5-shuv.1", undefined],
] as const)("extractBinaryChannel reads %s", (text, version, expected) => {
  expect(extractBinaryChannel(text, version)).toBe(expected)
})

test("extractBinaryChannel rejects an overlong channel", () => {
  expect(
    extractBinaryChannel(`--user-agent=opencode/${"a".repeat(257)}/2.4.5-shuv.1/cli`, "2.4.5-shuv.1"),
  ).toBeUndefined()
})

test("extractBinaryChannel falls back to an earlier occurrence", () => {
  const text = "--user-agent=opencode/dev/2.4.5-shuv.1/cli trailing /2.4.5-shuv.1/cli"
  expect(extractBinaryChannel(text, "2.4.5-shuv.1")).toBe("dev")
})

test("readBinaryChannel finds the channel in the tail", async () => {
  const { binaryPath } = await fixture("2.4.5-shuv.1", undefined, "junk --user-agent=opencode/latest/2.4.5-shuv.1/cli")
  expect(await readBinaryChannel(binaryPath, "2.4.5-shuv.1")).toBe("latest")
})

test("readBinaryChannel streams past the tail of a large binary", async () => {
  const marker = Buffer.from("--user-agent=opencode/dev/2.4.5-shuv.1/cli", "latin1")
  const body = Buffer.alloc(2 * 1024 * 1024 + 4096)
  marker.copy(body, 0)
  const { binaryPath } = await fixture("2.4.5-shuv.1")
  await Bun.write(binaryPath, body)
  expect(await readBinaryChannel(binaryPath, "2.4.5-shuv.1")).toBe("dev")
})

test("readBinaryChannel returns undefined without metadata", async () => {
  const { binaryPath } = await fixture("2.4.5-shuv.1", undefined, "no metadata")
  expect(await readBinaryChannel(binaryPath, "2.4.5-shuv.1")).toBeUndefined()
})

test.each(["latest", "dev", "beta", "next"] as const)("validateBundledCliPackage accepts %s", async (channel) => {
  const { directory, binaryPath } = await fixture("2.4.5-shuv.1", channel)
  expect(await validateBundledCliPackage(directory, binaryPath)).toEqual({ version: "2.4.5-shuv.1", channel })
})

test("validateBundledCliPackage accepts a release tarball without a channel", async () => {
  const { directory, binaryPath } = await fixture("2.4.5-shuv.1", undefined, "no metadata")
  expect(await validateBundledCliPackage(directory, binaryPath)).toEqual({
    version: "2.4.5-shuv.1",
    channel: undefined,
  })
})

test.each([
  ["not json", "invalid JSON"],
  ["{}", "no version"],
  [JSON.stringify({ version: "" }), "no version"],
  [JSON.stringify({ version: 12 }), "no version"],
  [JSON.stringify({ version: "2.4.5-shuv.1", channel: "" }), "invalid channel"],
  [JSON.stringify({ version: "2.4.5-shuv.1", channel: 12 }), "invalid channel"],
] as const)("validateBundledCliPackage rejects malformed manifest %s", async (manifest, message) => {
  const { directory, binaryPath } = await fixtureWithManifest(manifest)
  await expect(validateBundledCliPackage(directory, binaryPath)).rejects.toThrow(message)
})

test.each(["integration-v2", "feat-foo", "local", "prod"] as const)(
  "validateBundledCliPackage rejects the %s channel manifest",
  async (channel) => {
    const { directory, binaryPath } = await fixture("0.0.0-x-1", channel)

    await expect(validateBundledCliPackage(directory, binaryPath)).rejects.toThrow(channel)
    await expect(validateBundledCliPackage(directory, binaryPath)).rejects.toThrow(
      `service-${channel.replace(/[^a-zA-Z0-9._-]/g, "-")}.json`,
    )
  },
)

test.each(["integration-v2", "feat/foo"] as const)(
  "validateBundledCliPackage rejects the %s binary channel",
  async (channel) => {
    const { directory, binaryPath } = await fixture(
      "2.4.5-shuv.1",
      undefined,
      `--user-agent=opencode/${channel}/2.4.5-shuv.1/cli`,
    )

    await expect(validateBundledCliPackage(directory, binaryPath)).rejects.toThrow(channel)
  },
)

test.each(["0.0.0-broken", "0.0.0-dev"] as const)(
  "validateBundledCliPackage rejects the unparseable preview %s",
  async (version) => {
    const { directory, binaryPath } = await fixture(version, undefined, "no metadata")

    await expect(validateBundledCliPackage(directory, binaryPath)).rejects.toThrow("records no usable build channel")
  },
)

test("validateBundledCliPackage reads a preview channel from the binary", async () => {
  const { directory, binaryPath } = await fixture("0.0.0-dev-1", undefined, "--user-agent=opencode/dev/0.0.0-dev-1/cli")
  expect(await validateBundledCliPackage(directory, binaryPath)).toEqual({ version: "0.0.0-dev-1", channel: "dev" })
})

test("validateBundledCliPackage parses a preview channel from the version", async () => {
  const { directory, binaryPath } = await fixture("0.0.0-dev-1", undefined, "no metadata")
  expect(await validateBundledCliPackage(directory, binaryPath)).toEqual({ version: "0.0.0-dev-1", channel: "dev" })
})

test("copyBuiltCliToResources leaves an existing destination untouched when it rejects", async () => {
  const { parent } = await fixture("0.0.0-integration-v2-1", "integration-v2")
  const dest = path.join(parent, "resources", cliResource(cli.os))
  const versionPath = cliVersionPath(dest)
  await mkdir(path.dirname(dest), { recursive: true })
  await Bun.write(dest, "existing cli")
  await Bun.write(versionPath, "2.4.5-shuv.1")

  await expect(copyBuiltCliToResources(parent, dest)).rejects.toThrow("integration-v2")
  expect(await Bun.file(dest).text()).toBe("existing cli")
  expect(await Bun.file(versionPath).text()).toBe("2.4.5-shuv.1")
})

test("resolveLinuxTargets defaults to every target", () => {
  expect(resolveLinuxTargets(undefined)).toEqual(["AppImage", "deb", "rpm"])
})

test.each([
  ["AppImage", ["AppImage"]],
  ["deb,rpm", ["deb", "rpm"]],
  ["rpm, AppImage", ["rpm", "AppImage"]],
] as const)("resolveLinuxTargets parses %s", (raw, expected) => {
  expect(resolveLinuxTargets(raw)).toEqual(expected)
})

test("resolveLinuxTargets deduplicates preserving order", () => {
  expect(resolveLinuxTargets("deb,deb,AppImage,rpm,AppImage")).toEqual(["deb", "AppImage", "rpm"])
})

test.each(["", "   ", "AppImage,", ",deb", "appimage", "snap", "AppImage,snap"] as const)(
  "resolveLinuxTargets rejects %j",
  (raw) => {
    expect(() => resolveLinuxTargets(raw)).toThrow("AppImage, deb, rpm")
  },
)
