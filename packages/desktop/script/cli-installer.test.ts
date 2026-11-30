import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

test.skipIf(process.platform === "win32")("installs Shuvcode and adds its bin to PATH once without an OpenCode shim", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "shuvcode-install-"))
  const home = path.join(root, "test home")
  const binary = path.join(root, "bundled-cli")
  const script = fileURLToPath(new URL("../../../install", import.meta.url))
  const env = { ...process.env, HOME: home, ZDOTDIR: home, SHELL: "/bin/zsh", GITHUB_ACTIONS: "false" }

  try {
    mkdirSync(home)
    await Bun.write(binary, '#!/bin/sh\nprintf "shuvcode v2.4.2-shuv.3\\n"\n')

    for (const _ of [1, 2]) {
      const result = Bun.spawnSync(["bash", script, "--shuvcode", "--binary", binary], { env })
      expect(result.exitCode, result.stderr.toString()).toBe(0)
    }

    const bin = path.join(home, ".shuvcode", "bin")
    const run = Bun.spawnSync(["bash", "-c", 'source "$HOME/.zshrc"; shuvcode --version'], { env })

    expect(run.stdout.toString()).toBe("shuvcode v2.4.2-shuv.3\n")
    expect(await Bun.file(path.join(home, ".zshrc")).text()).toBe('\n# shuvcode\nexport PATH="$HOME/.shuvcode/bin":$PATH\n')
    expect(await Bun.file(path.join(bin, "opencode2")).exists()).toBe(false)
    expect(await Bun.file(path.join(home, ".opencode", "bin", "opencode")).exists()).toBe(false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
