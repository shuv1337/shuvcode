#!/usr/bin/env bun

import { $ } from "bun"
import { createHash } from "node:crypto"
import { createReadStream, createWriteStream } from "node:fs"
import { copyFile, mkdir, readdir, stat } from "node:fs/promises"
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
 * Turns the Rune package in `packed` into the Desktop release asset for `target` and its `.sha256` file,
 * under the names `shuvcode upgrade` downloads them by.
 */
export async function stageDesktopAsset(
  input: Release & { readonly target: string; readonly packed: string; readonly outdir: string },
) {
  const asset = desktopAssets(input).find((item) => item.target === input.target)
  if (!asset)
    throw new Error(`No Desktop release asset is defined for target ${input.target} on the ${input.channel} channel`)
  const suffixes = {
    darwin: [".app.tar.gz", ".app.tar"],
    linux: [".AppImage"],
    win32: [`-${asset.target}-setup.exe`],
  }[asset.platform]
  const packed = (await readdir(input.packed)).filter((file) => suffixes.some((suffix) => file.endsWith(suffix))).sort()
  if (packed.length !== 1)
    throw new Error(
      `Expected one ${suffixes.join(" or ")} file in ${input.packed}, found ${packed.join(", ") || "none"}`,
    )
  const file = path.join(input.outdir, asset.name)
  const source = path.join(input.packed, packed[0])
  const plainTar = source.endsWith(".app.tar")
  if (asset.platform === "darwin") await verifyMacArchive(source, input.version, !plainTar)
  if (asset.platform === "win32") await DesktopUpdate.verifyWindowsSetup(source)
  await mkdir(input.outdir, { recursive: true })
  if (plainTar) await pipeline(createReadStream(source), createGzip(), createWriteStream(file))
  else await copyFile(source, file)
  const sha256 = await digest(file)
  await Bun.write(`${file}.sha256`, `${sha256}  ${asset.name}\n`)
  return { name: asset.name, file, sha256, source }
}

/** Verify the full release unless a PR explicitly selects its build targets. */
export async function verifyDesktopAssets(
  input: Release & { readonly directory: string; readonly targets?: readonly string[] },
) {
  const all = desktopAssets(input)
  const targets = input.targets
  const assets = targets ? all.filter((asset) => targets.includes(asset.target)) : all
  // Each asset appears once, so unknown and repeated targets both leave the selection short.
  if (targets && (!targets.length || assets.length !== targets.length))
    throw new Error(
      `Invalid Desktop targets: expected a nonempty, unique subset of ${all.map((asset) => asset.target).join(", ")}`,
    )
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
        if (asset.platform === "darwin") {
          return verifyMacArchive(file, input.version, true).catch((cause: Error) => cause.message)
        }
        if (asset.platform === "win32") {
          return DesktopUpdate.verifyWindowsSetup(file).catch((cause: Error) => cause.message)
        }
        return undefined
      }),
    )
  ).filter((problem) => problem !== undefined)
  if (problems.length > 0) throw new Error(`Desktop release assets failed verification:\n${problems.join("\n")}`)
  return assets.map((asset) => asset.name)
}

async function verifyMacArchive(archive: string, expected: string, gzipped: boolean) {
  const member = async (name: string) => {
    const entry = `${DesktopUpdate.bundle}/${name}`
    const result = await $`tar ${gzipped ? "-xzOf" : "-xOf"} ${archive} ${entry}`.quiet().nothrow()
    if (result.exitCode !== 0) throw new Error(`${archive}: could not read ${entry} from the macOS archive`)
    return result.text()
  }
  const plist = await member("Contents/Info.plist")
  const id = DesktopUpdate.bundleIdentifier(plist)
  if (id !== DesktopUpdate.bundleID)
    throw new Error(`${archive}: macOS bundle identifier is ${id ?? "missing"}, expected ${DesktopUpdate.bundleID}`)
  const version = DesktopUpdate.bundleVersion(plist)
  if (version !== expected)
    throw new Error(`${archive}: CFBundleShortVersionString is ${version ?? "missing"}, expected ${expected}`)
  const marker = await member(DesktopUpdate.bundledVersion.replaceAll(path.sep, "/"))
  if (marker.trim() !== expected) throw new Error(`${archive}: shuvcode-cli.version does not match ${expected}`)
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

  const release = readRelease(process.env)
  if (list || directory) {
    const names = desktopAssets(release).map((asset) => asset.name)
    if (list && names.length > 0) console.log(names.join("\n"))
    if (directory) {
      const flags = process.argv.filter((arg) => arg === "--targets" || arg.startsWith("--targets="))
      if (flags.length > 1 || flags[0] === "--targets") throw new Error("Specify --targets=<target,...> once")
      const verified = await verifyDesktopAssets({ ...release, directory, targets: option("targets")?.split(",") })
      console.log(
        verified.length > 0
          ? `Verified ${verified.join(", ")}`
          : `The ${release.channel} channel has no Desktop release assets`,
      )
    }
  }

  if (!list && !directory) {
    requireForkRepository(process.env.GITHUB_REPOSITORY ?? process.env.GH_REPO)
    const outdir = option("outdir")
    const target = option("target")
    const packed = option("packed")
    if (!outdir || !target || !packed)
      throw new Error(
        "Usage: bun script/desktop-release.ts --target=<target> --packed=<directory> --outdir=<directory> | --list | --verify=<directory> [--targets=<target,...>]",
      )

    const staged = await stageDesktopAsset({ ...release, target, packed, outdir })
    console.log(`Staged ${staged.name} (sha256 ${staged.sha256})`)
  }
}
