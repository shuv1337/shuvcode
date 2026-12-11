import { expect, test } from "bun:test"
import { chmod, mkdir, writeFile } from "node:fs/promises"
import { delimiter, join } from "node:path"
import { Service } from "../src/promise/service"
import { chooseLaunch } from "../src/service-launch"
import { serviceFixture } from "./fixture/service-fixture"
import { accelerate } from "./fixture/service-timing"

const ensure = accelerate(Service.ensure)

test.each([
  { platform: "linux", systemdRun: "/usr/bin/systemd-run", userManager: true, scoped: true },
  { platform: "linux", systemdRun: "/usr/bin/systemd-run", userManager: false, scoped: false },
  { platform: "linux", systemdRun: undefined, userManager: true, scoped: false },
  { platform: "darwin", systemdRun: "/usr/bin/systemd-run", userManager: true, scoped: false },
  { platform: "win32", systemdRun: "/usr/bin/systemd-run", userManager: true, scoped: false },
] as const)("selects scoped=$scoped on $platform (systemd-run: $systemdRun, manager: $userManager)", (input) => {
  const command = "/opt/shuvcode"
  const args = ["serve", "--service"]
  const launch = chooseLaunch({ ...input, command, args, unit: "shuvcode-service-01234567" })
  expect(launch.scoped).toBe(input.scoped)
  expect(launch.command).toBe(input.scoped ? input.systemdRun : command)
  expect(launch.args).toEqual(
    input.scoped
      ? [
          "--user",
          "--scope",
          "--quiet",
          "--collect",
          "--unit=shuvcode-service-01234567",
          "--description=Shuvcode background service",
          "--",
          command,
          ...args,
        ]
      : args,
  )
})

// The exec shim tests launch behavior without starting any real systemd units.
test.skipIf(process.platform !== "linux").each(["scope", "rejected", "missing", "payload-failed", "custom"] as const)(
  "launches the managed service with a %s wrapper scenario",
  async (scenario) => {
    await using fixture = await serviceFixture()
    const runtime = join(fixture.directory, "runtime")
    const shim = join(fixture.directory, "systemd-run")
    const argv = join(fixture.directory, "argv")
    const registration = fixture.registration
    await mkdir(runtime)
    await writeFile(join(runtime, "bus"), "")
    await writeFile(
      shim,
      scenario === "missing"
        ? "#!/no-such-test-interpreter-569\n"
        : `#!/bin/sh
printf '%s\\n' "$@" > "$SCOPE_ARGV"
printf '%s\\n' "$$" "$SERVICE_TEST_VALUE" "$OPENCODE_PTY_HANDOFF" "\${APPIMAGE-unset}" > "$SCOPE_ARGV.env"
if [ "$SCOPE_TEST_SCENARIO" = rejected ]; then
  printf '%s\\n' 'Failed to start transient scope unit: access denied' >&2
  exit 1
fi
while [ "$1" != -- ]; do shift; done
shift
exec "$@"
`,
    )
    await chmod(shim, 0o700)
    const handoff = {
      directory: fixture.directory,
      instanceID: "scope-test",
      ticket: "synthetic-ticket",
      expiresAt: Date.now() + 30_000,
    }
    await Bun.write(
      registration + ".pty-handoff",
      JSON.stringify({ handoff, expiresAt: handoff.expiresAt, source: { pid: 1, url: "http://localhost" } }),
    )
    const command = fixture.command("scope-payload", scenario === "payload-failed" ? "fail" : "ready")
    const result = ensure(
      {
        file: registration,
        command,
        systemdScope: scenario === "custom" ? undefined : true,
        env: {
          PATH: fixture.directory + delimiter + process.env.PATH,
          XDG_RUNTIME_DIR: runtime,
          SCOPE_ARGV: argv,
          SCOPE_TEST_SCENARIO: scenario,
          SERVICE_TEST_VALUE: "synthetic-saved-value",
        },
      },
      { spawnDelay: 1_000 },
    )
    if (scenario === "payload-failed") {
      await expect(result).rejects.toThrow("Failed to initialize service storage")
    } else {
      const endpoint = await result
      expect((await Bun.file(registration).json()).url).toBe(endpoint.url)
    }
    const starts = await fixture.starts()
    expect(starts).toHaveLength(1)

    if (scenario === "custom" || scenario === "missing") {
      expect(await Bun.file(argv).exists()).toBe(false)
      return
    }
    const captured = (await Bun.file(argv).text()).trim().split("\n")
    expect(captured).toEqual([
      "--user",
      "--scope",
      "--quiet",
      "--collect",
      expect.stringMatching(/^--unit=shuvcode-service-[0-9a-f]{8}$/),
      "--description=Shuvcode background service",
      "--",
      ...command,
    ])
    const environment = (await Bun.file(argv + ".env").text()).trim().split("\n")
    expect(environment.slice(1)).toEqual(["synthetic-saved-value", JSON.stringify(handoff), "unset"])
    if (scenario === "scope" || scenario === "payload-failed") expect(Number(environment[0])).toBe(starts[0])
    if (scenario === "rejected") expect(Number(environment[0])).not.toBe(starts[0])
  },
)
