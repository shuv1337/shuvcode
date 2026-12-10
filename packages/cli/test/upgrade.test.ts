import { describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { stripVTControlCharacters } from "node:util"
import { cleanProcessEnv } from "./fixture/clean-env"
import { renderHelp } from "./fixture/help"

describe.concurrent("upgrade command", () => {
  test("is registered in root help and documents its options", async () => {
    const root = await renderHelp(["--help"])
    const help = await renderHelp(["upgrade", "--help"])
    expect(root.exitCode).toBe(0)
    expect(root.stdout).toContain("upgrade")
    expect(help.exitCode).toBe(0)
    expect(help.stdout).toContain("[<target>]")
    expect(help.stdout).toContain("--method")
    expect(help.stdout).toContain("-m")
    expect(help.stdout).toContain("--skip-desktop")
  })

  test("detects the installation method and resolves the latest version", async () => {
    const result = await cli([])
    expect(result.exitCode).toBe(0)
    expect(result.events).toEqual(["method", "latest", { method: "npm", version: "0.0.0-beta-new" }])
    expect(result.stdout).toContain("Upgrade complete")
  })

  test("resolves the latest version for an explicit method without detection", async () => {
    const result = await cli(["--method", "pnpm"], { UPGRADE_TEST_METHOD: "brew" })
    expect(result.exitCode).toBe(0)
    expect(result.events).toEqual(["latest", { method: "pnpm", version: "0.0.0-beta-new" }])
  })

  test("accepts an explicit version and method without detection or a version lookup", async () => {
    const result = await cli(["v0.0.0-beta-target", "--method", "pnpm"])
    expect(result.exitCode).toBe(0)
    expect(result.events).toEqual([{ method: "pnpm", version: "v0.0.0-beta-target" }])
    expect(result.stdout).toContain("0.0.0-beta-old → 0.0.0-beta-target")
  })

  test("accepts the short method flag and an explicit major upgrade", async () => {
    const result = await cli(["2.0.0", "-m", "bun"])
    expect(result.exitCode).toBe(0)
    expect(result.events).toEqual([{ method: "bun", version: "2.0.0" }])
  })

  test("skips the already installed version", async () => {
    const result = await cli(["v0.0.0-beta-old"])
    expect(result.exitCode).toBe(0)
    expect(result.events).toEqual(["method"])
    expect(result.stdout).toContain("already installed")
  })

  test("requires an explicit method when detection fails", async () => {
    const result = await cli([], { UPGRADE_TEST_METHOD: "unknown" })
    expect(result.exitCode).toBe(1)
    expect(result.events).toEqual(["method"])
    expect(result.stdout).toContain("Could not detect the installation method")
    expect(result.stdout).toContain(process.execPath)
    expect(result.stdout).toContain("npm install --global shuvcode")
    expect(result.stdout).toContain("--method")
  })

  test("rejects unsupported methods before attempting an upgrade", async () => {
    const result = await cli(["--method", "apt"])
    expect(result.exitCode).not.toBe(0)
    expect(result.events).toEqual([])
  })

  test("reports version lookup failures without installing", async () => {
    const result = await cli([], { UPGRADE_TEST_LATEST_ERROR: "1" })
    expect(result.exitCode).toBe(1)
    expect(result.events).toEqual(["method", "latest"])
    expect(result.stdout).toContain("Update check failed")
  })

  test("reports installation failures with a nonzero exit code", async () => {
    const result = await cli([], { UPGRADE_TEST_INSTALL_ERROR: "1" })
    expect(result.exitCode).toBe(1)
    expect(result.stdout).toContain("Upgrade failed")
    expect(result.stdout).toContain("Permission denied")
    expect(result.stdout).not.toContain("Upgrade complete")
  })

  test("refreshes Desktop after the CLI, to the version it installed", async () => {
    const result = await cli([], { UPGRADE_TEST_DESKTOP: "updated" })
    expect(result.exitCode).toBe(0)
    expect(result.events).toEqual([
      "method",
      "latest",
      { method: "npm", version: "0.0.0-beta-new" },
      { desktop: "0.0.0-beta-new" },
    ])
    expect(result.stdout).toContain("Upgrade complete")
    expect(result.stdout).toContain("Shuvcode Desktop updated to 0.0.0-beta-new")
    expect(result.stdout).toContain("Restart Shuvcode Desktop")
  })

  test("leaves Desktop alone with --skip-desktop and when the CLI install fails", async () => {
    const [skipped, failed] = await Promise.all([
      cli(["--skip-desktop"], { UPGRADE_TEST_DESKTOP: "updated" }),
      cli([], { UPGRADE_TEST_DESKTOP: "updated", UPGRADE_TEST_INSTALL_ERROR: "1" }),
    ])
    expect(skipped.exitCode).toBe(0)
    expect(skipped.events).toEqual(["method", "latest", { method: "npm", version: "0.0.0-beta-new" }])
    expect(skipped.stdout).not.toContain("Shuvcode Desktop")
    expect(failed.exitCode).toBe(1)
    expect(failed.events).toEqual(["method", "latest", { method: "npm", version: "0.0.0-beta-new" }])
  })

  test("completes the upgrade when Desktop cannot be refreshed", async () => {
    const [failed, skipped] = await Promise.all([
      cli([], { UPGRADE_TEST_DESKTOP: "failed" }),
      cli([], { UPGRADE_TEST_DESKTOP: "skipped" }),
    ])
    expect(failed.exitCode).toBe(0)
    expect(failed.stdout).toContain("Upgrade complete")
    expect(failed.stdout).toContain("Shuvcode Desktop was not updated. The download failed its SHA-256 check.")
    expect(failed.stdout).toContain("run shuvcode upgrade again to retry")
    expect(skipped.exitCode).toBe(0)
    expect(skipped.stdout).toContain("Shuvcode Desktop was not updated. The installed app is newer than this release.")
  })

  test("still checks Desktop when the CLI is already on the requested version", async () => {
    const [current, ahead] = await Promise.all([
      cli(["v0.0.0-beta-old"], { UPGRADE_TEST_DESKTOP: "current" }),
      cli(["v0.0.0-beta-old"], { UPGRADE_TEST_DESKTOP: "skipped" }),
    ])
    expect(current.exitCode).toBe(0)
    expect(current.events).toEqual(["method", { desktop: "0.0.0-beta-old" }])
    expect(current.stdout).toContain("Shuvcode Desktop is already 0.0.0-beta-old")
    // A Desktop the refresh declines to touch, such as a newer one, does not turn the no-op upgrade into a failure.
    expect(ahead.exitCode).toBe(0)
    expect(ahead.events).toEqual(["method", { desktop: "0.0.0-beta-old" }])
    expect(ahead.stdout).toContain("Shuvcode Desktop was not updated. The installed app is newer than this release.")
  })
})

async function cli(args: string[], env: Record<string, string> = {}, entry = "fixture/upgrade.ts") {
  const root = await mkdtemp(path.join(os.tmpdir(), "opencode-upgrade-"))
  try {
    const child = Bun.spawn(
      [process.execPath, "--define", 'OPENCODE_VERSION="0.0.0-beta-old"', path.join(import.meta.dir, entry), ...args],
      {
        cwd: path.join(import.meta.dir, ".."),
        env: {
          ...cleanProcessEnv(),
          OPENCODE_TEST_HOME: root,
          XDG_DATA_HOME: path.join(root, "data"),
          XDG_CONFIG_HOME: path.join(root, "config"),
          XDG_CACHE_HOME: path.join(root, "cache"),
          XDG_STATE_HOME: path.join(root, "state"),
          OPENCODE_DISABLE_AUTOUPDATE: "1",
          ...env,
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    )
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    // A stopped spinner leaves a cursor escape in front of whatever is printed next.
    const events = stripVTControlCharacters(stdout)
      .split("\n")
      .filter((line) => line.startsWith("EVENT "))
      .map((line) => JSON.parse(line.slice(6)))
    expect(await Bun.file(path.join(root, "state", "shuvcode", "service-local.json")).exists()).toBe(false)
    return { stdout, stderr, exitCode, events }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}
