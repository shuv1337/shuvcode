import { expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { RemoteCli } from "./remote-cli"
import { discoverScript, parseRegistration } from "./ssh/bootstrap"
import { wslCliInstallCommand } from "./wsl/runtime"

const version = "2.4.2-shuv.3"

const sshDirectory = `.shuvcode/desktop-ssh/${version}`

const posixTest = test.skipIf(process.platform === "win32")

posixTest.each([
  { name: "SSH upload", directory: sshDirectory, usesPath: false },
  { name: "WSL npm download", directory: ".shuvcode/bin", usesPath: true },
])("$name installs and finds the versioned Shuvcode binary", async (row) => {
  const root = mkdtempSync(join(tmpdir(), "shuvcode-remote-cli-"))
  const home = join(root, "home")
  const tools = join(root, "tools")
  const archive = join(root, "release.tgz")
  const registryRequest = join(root, "requested-url")
  const state = join(root, "state")

  const env = {
    ...process.env,
    HOME: home,
    PATH: `${tools}:/usr/bin:/bin`,
    SHELL: "/bin/zsh",
    ZDOTDIR: home,
    XDG_STATE_HOME: state,
    RELEASE_ARCHIVE: archive,
    REGISTRY_REQUEST: registryRequest,
  }

  const registration = { url: "http://127.0.0.1:4919", password: "fixture", pid: 20, version }

  async function executable(file: string, body: string) {
    await Bun.write(file, `#!/bin/sh\n${body}\n`)
    chmodSync(file, 0o755)
  }

  try {
    mkdirSync(home)
    await executable(join(root, "package/bin/shuvcode"), `case "$1" in
  --version) printf 'shuvcode v${version}\\n' ;;
  service) printf '${registration.url}\\n' ;;
esac`)
    await executable(join(tools, "uname"), `case "$1" in -s) printf Linux;; -m) printf aarch64;; esac`)
    await executable(join(tools, "ldd"), "printf musl")
    await executable(join(tools, "curl"), `while [ "$1" != "-o" ]; do
  case "$1" in https://*) printf '%s' "$1" > "$REGISTRY_REQUEST";; esac
  shift
done
cp "$RELEASE_ARCHIVE" "$2"`)

    const pack = Bun.spawnSync(["tar", "-czf", archive, "-C", root, "package/bin/shuvcode"], { env })
    expect(pack.exitCode, pack.stderr.toString()).toBe(0)

    const script = row.usesPath
      ? wslCliInstallCommand({ version })
      : RemoteCli.installScript({ version, directory: sshDirectory, source: { type: "archive" } })

    const run = () => Bun.spawnSync(["sh", "-c", script], { env, stdin: Bun.file(archive) })

    for (const _ of [1, 2]) {
      const result = run()
      expect(result.exitCode, result.stderr.toString()).toBe(0)
    }

    expect(await Bun.file(join(home, row.directory, "shuvcode")).exists()).toBe(true)
    expect(await Bun.file(join(home, ".opencode/bin/opencode")).exists()).toBe(false)

    if (row.usesPath) {
      expect(await Bun.file(registryRequest).text()).toBe(
        "https://registry.npmjs.org/shuvcode-linux-arm64-musl/-/shuvcode-linux-arm64-musl-2.4.2-shuv.3.tgz",
      )
      expect(await Bun.file(join(home, ".zshrc")).text()).toBe('\n# shuvcode\nexport PATH="$HOME/.shuvcode/bin":$PATH\n')
      expect(Bun.spawnSync(["sh", "-c", RemoteCli.discoverScript()], { env }).stdout.toString().trim()).toBe(
        join(home, ".shuvcode/bin/shuvcode"),
      )

      return
    }

    expect(await Bun.file(join(home, ".zshrc")).exists()).toBe(false)
    await Bun.write(join(state, "shuvcode/service.json"), JSON.stringify(registration))
    const discovered = Bun.spawnSync(["sh", "-c", discoverScript], { env })

    expect(discovered.exitCode, discovered.stderr.toString()).toBe(0)
    expect(parseRegistration(discovered.stdout.toString())).toEqual(registration)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
