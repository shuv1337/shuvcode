import { chmod, mkdir, mkdtemp, rename, rm } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"

// Keep the version and scan flags in sync with shark's fleet-hygiene.yml.
const version = "8.21.2"
const os = process.platform === "win32" ? "windows" : process.platform
const arch = process.arch
if (!(["linux", "darwin"].includes(os) && ["x64", "arm64"].includes(arch)) && !(os === "windows" && arch === "x64")) {
  throw new Error(`Gitleaks ${version} is not available for this Bun platform: ${os}/${arch}`)
}

const cache = path.join(process.env.XDG_CACHE_HOME || path.join(homedir(), ".cache"), "shuvcode-dev")
const executable = os === "windows" ? "gitleaks.exe" : "gitleaks"
const binary = path.resolve(cache, `gitleaks-${version}-${os}-${arch}${os === "windows" ? ".exe" : ""}`)
if (!(await Bun.file(binary).exists())) {
  const archive = `gitleaks_${version}_${os}_${arch}.${os === "windows" ? "zip" : "tar.gz"}`
  const checksums = await (await download(`gitleaks_${version}_checksums.txt`)).text()
  const expected = checksums
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .find((entry) => entry[1] === archive)?.[0]
  if (!expected || !/^[a-f0-9]{64}$/.test(expected)) throw new Error(`Missing SHA-256 checksum for ${archive}`)

  const bytes = await (await download(archive)).arrayBuffer()
  if (Bun.CryptoHasher.hash("sha256", bytes, "hex") !== expected) throw new Error(`SHA-256 mismatch for ${archive}`)

  await mkdir(cache, { recursive: true })
  const temp = await mkdtemp(path.join(cache, "gitleaks-install-"))
  try {
    await Bun.write(path.join(temp, archive), bytes)
    const extract = Bun.spawn(["tar", "-xf", archive, executable], { cwd: temp, stderr: "inherit" })
    if ((await extract.exited) !== 0) throw new Error(`Could not extract ${executable} from ${archive}`)
    await chmod(path.join(temp, executable), 0o755)
    await rename(path.join(temp, executable), binary)
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
}

const root = path.resolve(import.meta.dir, "..")
const config = (await Bun.file(path.join(root, ".gitleaks.toml")).exists()) ? ["--config", ".gitleaks.toml"] : []
const scan = Bun.spawn([binary, "dir", ".", ...config, "--redact", "--no-banner", "--exit-code", "1"], {
  cwd: root,
  stdout: "inherit",
  stderr: "inherit",
})
process.exitCode = (await scan.exited) || (scan.signalCode ? 1 : 0)

async function download(asset: string) {
  const url = `https://github.com/gitleaks/gitleaks/releases/download/v${version}/${asset}`
  const response = await fetch(url, { signal: AbortSignal.timeout(60_000) })
  if (!response.ok) throw new Error(`Could not download ${asset}: HTTP ${response.status}`)
  return response
}
