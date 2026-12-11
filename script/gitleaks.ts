import { chmod, mkdir, mkdtemp, rename, rm } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"

// Keep the version, Linux x64 checksum, and scan flags in sync with shark's fleet-hygiene.yml.
const version = "8.21.2"
const platform = `${process.platform}_${process.arch}`
const expected = new Map([
  ["linux_x64", "5bc41815076e6ed6ef8fbecc9d9b75bcae31f39029ceb55da08086315316e3ba"],
  ["linux_arm64", "654c935542c89f565aabe7bf7c6c500830f116c114f0aeb509d2460c1ac2e6da"],
  ["darwin_x64", "5b42c6e4b1fd693eaeb2b5b7faa5f17a1434299d4deb2de63d4b2efd7c753128"],
  ["darwin_arm64", "cad3de5dc9a4d5447d967a70a4d49499c557f04db028274cc324f9ff983f6502"],
]).get(platform)
if (!expected) throw new Error(`Unsupported gitleaks platform: ${platform}. Use Linux or macOS (x64 or arm64).`)

const cache = path.join(process.env.XDG_CACHE_HOME || path.join(homedir(), ".cache"), "shuvcode-dev")
const binary = path.resolve(cache, `gitleaks-${version}-${platform}-${expected}`)
if (!(await Bun.file(binary).exists())) {
  const archive = `gitleaks_${version}_${platform}.tar.gz`
  const response = await fetch(`https://github.com/gitleaks/gitleaks/releases/download/v${version}/${archive}`, {
    signal: AbortSignal.timeout(60_000),
  })
  if (!response.ok) throw new Error(`Could not download ${archive}: HTTP ${response.status}`)
  const bytes = await response.arrayBuffer()
  if (Bun.CryptoHasher.hash("sha256", bytes, "hex") !== expected) throw new Error(`SHA-256 mismatch for ${archive}`)

  await mkdir(cache, { recursive: true })
  const temp = await mkdtemp(path.join(cache, "gitleaks-install-"))
  try {
    await Bun.write(path.join(temp, archive), bytes)
    const extract = Bun.spawn(["tar", "-xzf", archive, "gitleaks"], { cwd: temp, stderr: "inherit" })
    if ((await extract.exited) !== 0) throw new Error(`Could not extract gitleaks from ${archive}`)
    await chmod(path.join(temp, "gitleaks"), 0o755)
    await rename(path.join(temp, "gitleaks"), binary)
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
