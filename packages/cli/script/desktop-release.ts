#!/usr/bin/env bun

import { $ } from "bun"
import { createHash } from "node:crypto"
import { createReadStream, createWriteStream } from "node:fs"
import { mkdir, readdir } from "node:fs/promises"
import path from "node:path"
import { pipeline } from "node:stream/promises"
import { createGzip } from "node:zlib"
import { DesktopUpdate } from "../src/services/desktop-update"
import { requireForkRepository } from "./publish-ownership"

/**
 * Turns what `bun run pack` left in `packed` into the Desktop release asset for `target` and its `.sha256` file,
 * under the names `shuvcode upgrade` downloads them by.
 */
export async function stageDesktopAsset(input: {
  readonly version: string
  readonly target: string
  readonly packed: string
  readonly outdir: string
}) {
  const target = DesktopUpdate.targets.find((item) => item.name === input.target)
  if (!target) throw new Error(`No Desktop release asset is defined for target ${input.target}`)
  // macOS packs the app as an uncompressed tarball; the release asset is that tarball gzipped.
  const suffix = target.platform === "darwin" ? ".app.tar" : `.${target.extension}`
  const packed = (await readdir(input.packed)).filter((file) => file.endsWith(suffix)).sort()
  if (packed.length !== 1)
    throw new Error(`Expected one ${suffix} file in ${input.packed}, found ${packed.join(", ") || "none"}`)
  const name = DesktopUpdate.assetName(input.version, target)
  const file = path.join(input.outdir, name)
  await mkdir(input.outdir, { recursive: true })
  const source = path.join(input.packed, packed[0])
  await pipeline([
    createReadStream(source),
    ...(target.platform === "darwin" ? [createGzip()] : []),
    createWriteStream(file),
  ])
  const hash = createHash("sha256")
  await pipeline(createReadStream(file), hash)
  const sha256 = hash.digest("hex")
  await Bun.write(`${file}.sha256`, `${sha256}  ${name}\n`)
  return { name, file, sha256, source }
}

if (import.meta.main) {
  requireForkRepository(process.env.GITHUB_REPOSITORY ?? process.env.GH_REPO)
  const { Script } = await import("@opencode/script")
  const root = path.resolve(import.meta.dirname, "../../..")
  const outdir = process.argv.find((arg) => arg.startsWith("--outdir="))?.slice("--outdir=".length)
  const target = process.env.OPENCODE_TARGET
  if (!outdir || !target)
    throw new Error("Usage: OPENCODE_TARGET=<target> bun script/desktop-release.ts --outdir=<directory>")

  // The app must carry the CLI this release publishes, not whichever build was lying around.
  const bundled = (await Bun.file(path.join(root, "packages/desktop/resources/shuvcode-cli.version")).text()).trim()
  if (bundled !== Script.version)
    throw new Error(`Desktop bundles Shuvcode CLI ${bundled}, but this release is ${Script.version}`)

  const staged = await stageDesktopAsset({
    version: Script.version,
    target,
    packed: path.join(root, "dist/desktop"),
    outdir: path.resolve(outdir),
  })
  // `shuvcode upgrade` reads the release from this file after unpacking, so a renamed bundle must fail here.
  const entry = `${DesktopUpdate.bundle}/${DesktopUpdate.bundledVersion.replaceAll(path.sep, "/")}`
  if (
    target.startsWith("darwin-") &&
    Script.channel === "latest" &&
    !(await $`tar -tf ${staged.source}`.quiet().text()).split("\n").includes(entry)
  )
    throw new Error(`The packed macOS app has no ${entry}`)
  console.log(`Staged ${staged.name} (sha256 ${staged.sha256})`)
}
