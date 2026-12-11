import { expect, test } from "bun:test"
import { chmod, writeFile } from "node:fs/promises"
import { delimiter, join } from "node:path"
import { PtyHandoff } from "../src/pty-handoff"
import { contenderFinished, contenderPool, type ServiceContender } from "../src/service-contender"
import { chooseLaunch, systemdPreflight, userManagerKeepsScope } from "../src/service-launch"
import { defaultEnsureTiming } from "../src/service-timing"
import { serviceFixture } from "./fixture/service-fixture"

const systemd = { path: "/usr/bin/systemd-run", version: 253 }

test.each([
  { platform: "linux", systemd, scoped: true, oomPolicy: true },
  { platform: "linux", systemd: { ...systemd, version: 252 }, scoped: true, oomPolicy: false },
  { platform: "linux", systemd: { ...systemd, version: 235 }, scoped: false, oomPolicy: false },
  { platform: "linux", systemd: undefined, scoped: false, oomPolicy: false },
  { platform: "darwin", systemd, scoped: false, oomPolicy: false },
  { platform: "win32", systemd, scoped: false, oomPolicy: false },
] as const)("selects scoped=$scoped and oomPolicy=$oomPolicy on $platform (systemd: $systemd)", (input) => {
  const command = "/opt/shuvcode"
  const args = ["serve", "--service"]
  const launch = chooseLaunch({ ...input, command, args, unit: "shuvcode-service-01234567" })
  expect(launch.scoped).toBe(input.scoped)
  expect(launch.command).toBe(input.scoped ? input.systemd?.path : command)
  expect(launch.args).toEqual(
    input.scoped
      ? [
          "--user",
          "--scope",
          "--quiet",
          "--collect",
          "--unit=shuvcode-service-01234567",
          "--description=Shuvcode background service",
          ...(input.oomPolicy ? ["--property=OOMPolicy=continue"] : []),
          "--",
          command,
          ...args,
        ]
      : args,
  )
})

test("requires lingering or an exact match on the user's manager cgroup", () => {
  expect(userManagerKeepsScope(1000, "0::/user.slice/user-1000.slice/session-3.scope", false)).toBe(false)
  expect(userManagerKeepsScope(1000, "0::/system.slice/example.service", true)).toBe(true)
  expect(
    userManagerKeepsScope(1000, "0::/user.slice/user-1000.slice/user@1000.service/app.slice/tool.service", false),
  ).toBe(true)
  expect(userManagerKeepsScope(1000, "0::/system.slice/user@10000.service", false)).toBe(false)
})

// The exec shim tests launch behavior without starting any real systemd units.
test
  .skipIf(process.platform !== "linux")
  .each(["scope", "rejected", "missing", "payload-failed", "custom", "no-linger"] as const)(
  "launches the managed service with a %s wrapper scenario",
  async (scenario) => {
    await using fixture = await serviceFixture()
    const runtime = fixture.directory
    const shim = join(fixture.directory, "systemd-run")
    const argv = join(fixture.directory, "argv")
    const registration = fixture.registration
    const bus = Bun.listen({ unix: join(runtime, "bus"), socket: { data() {} } })
    try {
      await writeFile(
        shim,
        `#!/bin/sh
if [ "$1" = --version ]; then
  printf '%s\\n' 'systemd 253' >> "$SCOPE_ARGV.version"
  printf '%s\\n' 'systemd 253'
  if [ "$SCOPE_TEST_SCENARIO" = missing ]; then
    rm -- "$0"
  fi
  exit 0
fi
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
      const executable = command.shift()
      if (!executable) throw new Error("Missing fixture command")
      const env = await PtyHandoff.environment(registration, {
        PATH: fixture.directory + delimiter + process.env.PATH,
        XDG_RUNTIME_DIR: runtime,
        SCOPE_ARGV: argv,
        SCOPE_TEST_SCENARIO: scenario,
        SERVICE_TEST_VALUE: "synthetic-saved-value",
      })
      const pool = contenderPool(defaultEnsureTiming, (env) => systemdPreflight(env, () => scenario !== "no-linger"))
      const launch = () => pool.launch(executable, command, scenario !== "custom", env)
      const first = pool.spawn(launch(), env, 0, true)
      if (scenario === "payload-failed" || scenario === "rejected" || scenario === "missing") {
        await finished(first)
        const error = pool.reap()
        if (scenario === "payload-failed") expect(error?.message).toContain("synthetic payload failure")
        if (scenario === "rejected") expect(error?.message).toContain("transient scope unit: access denied")
        if (scenario === "missing") {
          expect(error).toBeUndefined()
          expect(pool.shouldRecruit(0, true)).toBe(true)
          const fallback = launch()
          expect(fallback.scoped).toBe(false)
          pool.spawn(fallback, env, 0, true)
          await fixture.waitForFile()
        } else {
          expect(pool.shouldRecruit(60_000, true)).toBe(false)
        }
      } else {
        await fixture.waitForFile()
      }
      const starts = await fixture.starts()
      expect(starts).toHaveLength(scenario === "rejected" ? 0 : 1)

      if (scenario === "custom" || scenario === "no-linger" || scenario === "missing") {
        expect(await Bun.file(argv).exists()).toBe(false)
        if (scenario === "missing") {
          expect(await Bun.file(argv + ".version").text()).toBe("systemd 253\n")
        } else {
          expect(await Bun.file(argv + ".version").exists()).toBe(false)
        }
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
        "--property=OOMPolicy=continue",
        "--",
        executable,
        ...command,
      ])
      const environment = (await Bun.file(argv + ".env").text()).trim().split("\n")
      expect(environment.slice(1)).toEqual(["synthetic-saved-value", JSON.stringify(handoff), "unset"])
      if (scenario === "scope" || scenario === "payload-failed") expect(Number(environment[0])).toBe(starts[0])
    } finally {
      bus.stop(true)
    }
  },
)

async function finished(contender: ServiceContender) {
  if (contenderFinished(contender)) return
  await new Promise((resolve) => contender.child.once("close", resolve))
}
