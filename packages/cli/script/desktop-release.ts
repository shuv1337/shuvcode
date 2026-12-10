#!/usr/bin/env bun

import { $ } from "bun"
import { createHash } from "node:crypto"
import { createReadStream, createWriteStream } from "node:fs"
import { mkdir, readdir, stat } from "node:fs/promises"
import path from "node:path"
import { pipeline } from "node:stream/promises"
import { createGzip } from "node:zlib"
import { explicitChannel } from "@opencode/script/version"
import { DesktopUpdate } from "../src/services/desktop-update"
import { requireForkRepository } from "./publish-ownership"

type Release = { readonly version: string; readonly channel: string }

/**
 * The release named by OPENCODE_VERSION and OPENCODE_CHANNEL, with the channel read exactly as the build and publish
 * scripts read it, so the Desktop plan cannot disagree with them about which channel is being released.
 */
export function readRelease(env: Record<string, string | undefined>): Release {
  const channel = explicitChannel(env.OPENCODE_CHANNEL)
  if (!env.OPENCODE_VERSION || !channel) throw new Error("Set OPENCODE_VERSION and OPENCODE_CHANNEL")
  return { version: env.OPENCODE_VERSION, channel }
}

/**
 * The Desktop assets a release carries: one per target on the stable channel, where they are production builds, and
 * none on any other channel. publish.yml builds, verifies and uploads exactly this list.
 */
export function desktopAssets(release: Release) {
  if (release.channel !== DesktopUpdate.channel) return []
  if (!DesktopUpdate.isRelease(release.version))
    throw new Error(`A ${release.channel} release must be versioned <upstream>-shuv.<n>, got ${release.version}`)
  return DesktopUpdate.targets.map((target) => ({
    target: target.name,
    platform: target.platform,
    name: DesktopUpdate.assetName(release.version, target),
  }))
}

/**
 * Turns what `bun run pack` left in `packed` into the Desktop release asset for `target` and its `.sha256` file,
 * under the names `shuvcode upgrade` downloads them by.
 */
export async function stageDesktopAsset(
  input: Release & { readonly target: string; readonly packed: string; readonly outdir: string },
) {
  const asset = desktopAssets(input).find((item) => item.target === input.target)
  if (!asset)
    throw new Error(`No Desktop release asset is defined for target ${input.target} on the ${input.channel} channel`)
  // macOS packs the app as an uncompressed tarball; the release asset is that tarball gzipped.
  const suffix = asset.platform === "darwin" ? ".app.tar" : path.extname(asset.name)
  const packed = (await readdir(input.packed)).filter((file) => file.endsWith(suffix)).sort()
  if (packed.length !== 1)
    throw new Error(`Expected one ${suffix} file in ${input.packed}, found ${packed.join(", ") || "none"}`)
  const file = path.join(input.outdir, asset.name)
  const source = path.join(input.packed, packed[0])
  await mkdir(input.outdir, { recursive: true })
  await pipeline([
    createReadStream(source),
    ...(asset.platform === "darwin" ? [createGzip()] : []),
    createWriteStream(file),
  ])
  const sha256 = await digest(file)
  await Bun.write(`${file}.sha256`, `${sha256}  ${asset.name}\n`)
  return { name: asset.name, file, sha256, source }
}

/** Checks that `directory` holds every Desktop asset of the release, each matching its `.sha256` file. */
export async function verifyDesktopAssets(input: Release & { readonly directory: string }) {
  const assets = desktopAssets(input)
  const problems = (
    await Promise.all(
      assets.map(async (asset) => {
        const file = path.join(input.directory, asset.name)
        const size = await stat(file).then(
          (info) => info.size,
          () => 0,
        )
        if (size === 0) return `${asset.name} is missing or empty`
        const expected = DesktopUpdate.parseChecksum(
          await Bun.file(`${file}.sha256`)
            .text()
            .catch(() => ""),
          asset.name,
        )
        if (!expected) return `${asset.name}.sha256 is missing or does not name ${asset.name}`
        const actual = await digest(file)
        if (actual !== expected) return `${asset.name} is ${actual}, but its .sha256 file says ${expected}`
        return undefined
      }),
    )
  ).filter((problem) => problem !== undefined)
  if (problems.length > 0) throw new Error(`Desktop release assets failed verification:\n${problems.join("\n")}`)
  return assets.map((asset) => asset.name)
}

async function digest(file: string) {
  const hash = createHash("sha256")
  await pipeline(createReadStream(file), hash)
  return hash.digest("hex")
}

if (import.meta.main) {
  const option = (name: string) => process.argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(`--${name}=`.length)
  const list = process.argv.includes("--list")
  const directory = option("verify")

  // --list prints only asset names, so these two modes read the release from the environment: importing
  // @opencode/script announces itself on stdout.
  if (list || directory) {
    const release = readRelease(process.env)
    const names = desktopAssets(release).map((asset) => asset.name)
    if (list && names.length > 0) console.log(names.join("\n"))
    if (directory) {
      const verified = await verifyDesktopAssets({ ...release, directory })
      console.log(
        verified.length > 0
          ? `Verified ${verified.join(", ")}`
          : `The ${release.channel} channel has no Desktop release assets`,
      )
    }
  }

  if (!list && !directory) {
    requireForkRepository(process.env.GITHUB_REPOSITORY ?? process.env.GH_REPO)
    const { Script } = await import("@opencode/script")
    const root = path.resolve(import.meta.dirname, "../../..")
    const outdir = option("outdir")
    const target = process.env.OPENCODE_TARGET
    if (!outdir || !target)
      throw new Error(
        "Usage: OPENCODE_TARGET=<target> bun script/desktop-release.ts --outdir=<directory> | --list | --verify=<directory>",
      )

    // The app must carry the CLI this release publishes, not whichever build was lying around.
    const bundled = (await Bun.file(path.join(root, "packages/desktop/resources/shuvcode-cli.version")).text()).trim()
    if (bundled !== Script.version)
      throw new Error(`Desktop bundles Shuvcode CLI ${bundled}, but this release is ${Script.version}`)

    const staged = await stageDesktopAsset({
      version: Script.version,
      channel: Script.channel,
      target,
      packed: path.join(root, "dist/desktop"),
      outdir: path.resolve(outdir),
    })
    // `shuvcode upgrade` only accepts a bundle with the production identifier that records its release, so a
    // renamed bundle or a changed app id must fail here, not on someone's machine.
    if (target.startsWith("darwin-")) {
      const contents = `${DesktopUpdate.bundle}/Contents`
      const recorded = `${DesktopUpdate.bundle}/${DesktopUpdate.bundledVersion.replaceAll(path.sep, "/")}`
      if (!(await $`tar -tf ${staged.source}`.quiet().text()).split("\n").includes(recorded))
        throw new Error(`The packed macOS app has no ${recorded}`)
      const id = DesktopUpdate.bundleIdentifier(
        await $`tar -xOf ${staged.source} ${contents}/Info.plist`.quiet().text(),
      )
      if (id !== DesktopUpdate.bundleID)
        throw new Error(`The packed macOS app is ${id ?? "unidentified"}, not ${DesktopUpdate.bundleID}`)
    }
    console.log(`Staged ${staged.name} (sha256 ${staged.sha256})`)
  }
}
