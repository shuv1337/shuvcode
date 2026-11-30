import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createWslRuntime, wslArgs, wslCliInstallCommand } from "./runtime"

test("wslArgs bypasses the distro default shell", () => {
  expect(wslArgs(["sh", "-lc", 'printf "%s\\n" "$HOME"'], "Debian")).toEqual([
    "-d",
    "Debian",
    "--exec",
    "sh",
    "-lc",
    'printf "%s\\n" "$HOME"',
  ])
  expect(wslArgs(["bash", "-se"], "Debian", "root")).toEqual([
    "-d",
    "Debian",
    "--user",
    "root",
    "--exec",
    "bash",
    "-se",
  ])
})

test.skipIf(process.platform === "win32")("a WSL local build quotes its Windows path and verifies the version before replacing the installed CLI", async () => {
  const home = mkdtempSync(join(tmpdir(), "shuvcode-wsl-"))
  const windowsPath = "C:\\Build's output\\shuvcode"
  const binary = join(home, "local build")
  const version = "2.4.2-shuv.3"
  const installed = join(home, ".shuvcode/bin/shuvcode")
  const env = { HOME: home, PATH: `${home}:/usr/bin:/bin` }

  try {
    await Bun.write(binary, `#!/bin/sh\nprintf 'shuvcode v${version}\\n'\n`)
    await Bun.write(
      join(home, "wslpath"),
      '#!/bin/sh\n[ "$1" = -a ] && [ "$2" = "$WINDOWS_PATH" ] && printf "%s\\n" "$LOCAL_BINARY"\n',
    )
    const chmod = Bun.spawnSync(["chmod", "+x", join(home, "wslpath")], { env })
    expect(chmod.exitCode, chmod.stderr.toString()).toBe(0)

    const install = (version: string) =>
      Bun.spawnSync(["sh", "-c", wslCliInstallCommand({ version, binary: windowsPath })], {
        env: { ...env, WINDOWS_PATH: windowsPath, LOCAL_BINARY: binary },
      })

    const success = install(version)
    expect(success.exitCode, success.stderr.toString()).toBe(0)

    await Bun.write(binary, "#!/bin/sh\nprintf 'shuvcode v0.0.0\\n'\n")
    expect(install(version).exitCode).not.toBe(0)
    expect(Bun.spawnSync([installed, "--version"], { env }).stdout.toString().trim()).toBe(`shuvcode v${version}`)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

// Exercise the real wsl.exe argv path: with `--`, WSL routes the command line through the distro's
// default shell, which expands `$cli` to "" before `sh` runs the script (#48640).
const runtime = createWslRuntime((key) => key)

const distro =
  process.platform === "win32" && (await runtime.probeRuntime()).available
    ? (await runtime.listInstalled().catch(() => [])).find((item) => item.isDefault)?.name
    : undefined

// A cold WSL VM takes several seconds to answer.
test.skipIf(!distro)(
  "inline scripts keep their own variable expansion inside WSL",
  async () => {
    const result = await runtime.runWslSh(['cli="from-script"', 'printf "%s\\n" "$cli"'].join("\n"), distro)
    expect(result.code).toBe(0)
    expect(result.stdout.trim()).toBe("from-script")
  },
  30_000,
)
