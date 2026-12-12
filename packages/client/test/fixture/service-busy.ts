import { expect, onTestFinished, setSystemTime, spyOn } from "bun:test"
import { readFileSync, renameSync, writeFileSync } from "node:fs"
import type { Endpoint, EnsureOptions, EnsureReason, StopOptions } from "../../src/service"
import type { EnsureTiming } from "../../src/service-timing"
import { serviceFixture } from "./service-fixture"

export async function verifyReplacementKeepsSuccessor(ensure: (options: EnsureOptions) => Promise<Endpoint>) {
  await using fixture = await serviceFixture()
  await using next = await serviceFixture()
  const existing = fixture.spawn("old")
  const successor = next.spawn("compatible")
  await Promise.all([fixture.waitForFile(), next.waitForFile()])
  const replacement = await Bun.file(next.registration).text()
  await Bun.write(fixture.registration + ".next", replacement)
  const starts: EnsureReason[] = []

  const endpoint = await ensure({
    file: fixture.registration,
    command: fixture.command("record-start"),
    onStart: (reason) => starts.push(reason),
    version: (version) => {
      if (version === "old") renameSync(fixture.registration + ".next", fixture.registration)
      return version.startsWith("2.")
    },
  })
  expect(endpoint.url).toBe(JSON.parse(replacement).url)
  expect(await Bun.file(fixture.registration).text()).toBe(replacement)
  expect(existing.exitCode).toBeNull()
  expect(successor.exitCode).toBeNull()
  expect(starts).toEqual([])
}

export async function verifyBusyService(
  mode: "hanging" | "slow" | "mismatch",
  ensure: (options: EnsureOptions) => Promise<Endpoint>,
) {
  await using fixture = await serviceFixture()
  const existing = fixture.spawn(mode === "mismatch" ? "slow" : mode)
  const registration = fixture.registration
  await fixture.waitForFile()
  const original = await Bun.file(registration).text()
  const info = JSON.parse(original)
  const sidecar = JSON.stringify({
    source: { id: info.id, pid: info.pid, url: info.url },
    handoff: null,
    expiresAt: Date.now() + 30_000,
  })
  await Bun.write(registration + ".pty-handoff", sidecar)

  const starts: EnsureReason[] = []
  // Keep real HTTP timeouts, but don't let scheduling consume the slow fixture's
  // retry budget before it answers. The hanging case exercises the real deadline.
  if (mode !== "hanging") {
    onTestFinished(() => setSystemTime())
    setSystemTime(new Date())
  }
  const endpoint = ensure({
    file: registration,
    version: mode === "mismatch" ? "other" : "test",
    mismatch: mode === "mismatch" ? "error" : undefined,
    command: fixture.command("record-start"),
    onStart: (reason) => starts.push(reason),
  })
  if (mode === "slow") {
    expect((await endpoint).url).toBe(info.url)
  } else if (mode === "hanging") {
    await expect(endpoint).rejects.toThrow(
      `The background service at ${info.url} (registered pid ${existing.pid}) is not responding. ` +
        "Run `shuvcode service restart` to recover, or pass --server.",
    )
    await fixture.waitForFile(registration + ".requests")
  } else {
    await expect(endpoint).rejects.toThrow("Background server version does not match this client")
  }

  if (mode !== "hanging") expect((await Bun.file(registration + ".requests").text()).trim().split("\n")).toHaveLength(4)
  expect(starts).toEqual([])
  expect(await Bun.file(registration + ".started").exists()).toBe(false)
  expect(existing.exitCode).toBeNull()
  expect(await fixture.signal()).toBeUndefined()
  expect(await Bun.file(registration).text()).toBe(original)
  expect(await Bun.file(registration + ".pty-handoff").text()).toBe(sidecar)
}

export async function verifyRefusedRegistration(
  ensure: (options: EnsureOptions, overrides: Partial<EnsureTiming>) => Promise<Endpoint>,
  answerBeforeRegistration = false,
) {
  await using fixture = await serviceFixture()
  const foreign = fixture.spawn("graceful")
  await fixture.waitForFile()
  const listener = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() })
  const url = listener.url.toString()
  const port = listener.port
  await listener.stop(true)
  const registration = fixture.registration
  const stale = JSON.stringify({ url, pid: foreign.pid, version: "test" })
  await Bun.write(registration, stale)
  const atStart: string[] = []

  const endpoint = await ensure(
    {
      file: registration,
      version: "test",
      command: answerBeforeRegistration
        ? fixture.command("answer-before-register", String(port))
        : fixture.command("delayed", "1"),
      onStart: (reason) => {
        expect(reason).toBe("missing")
        atStart.push(readFileSync(registration, "utf8"))
      },
    },
    { requestTimeout: 30, unresponsiveRetryTimeouts: [40, 60, 80, 80], promiseTimeout: 3_000 },
  )

  expect(atStart).toEqual([stale])
  expect(await fixture.starts()).toHaveLength(1)
  expect(endpoint.url).toBe((await Bun.file(registration).json()).url)
  if (answerBeforeRegistration) expect(endpoint.url).toBe(url)
  expect(foreign.exitCode).toBeNull()
  expect(await fixture.signal()).toBeUndefined()
}

export async function verifyStopClearsDeniedPid(stop: (options: StopOptions) => Promise<unknown>) {
  await using fixture = await serviceFixture()
  const foreign = fixture.spawn("graceful")
  const registration = fixture.registration
  await fixture.waitForFile()
  // A stop uses the registered PID even if the URL cannot be probed.
  await Bun.write(registration, JSON.stringify({ pid: foreign.pid, url: "unusable URL" }))
  const kill = process.kill
  const signal = spyOn(process, "kill").mockImplementation((pid, name) => {
    if (pid === foreign.pid) throw Object.assign(new Error("permission denied"), { code: "EPERM" })
    return kill(pid, name)
  })
  try {
    await stop({ file: registration })
    expect(signal.mock.calls.filter(([pid]) => pid === foreign.pid)).toEqual([[foreign.pid, "SIGTERM"]])
    expect(await Bun.file(registration).exists()).toBe(false)
    expect(foreign.exitCode).toBeNull()
  } finally {
    signal.mockRestore()
  }
}

export async function verifyRecruitmentRechecksRegistration(ensure: (options: EnsureOptions) => Promise<Endpoint>) {
  await using fixture = await serviceFixture()
  const successor = fixture.spawn("graceful")
  await fixture.waitForFile()
  const registration = fixture.registration
  const ready = await Bun.file(registration).text()
  // The old endpoint can't be probed. Publish the successor as the old liveness check completes.
  await Bun.write(registration, JSON.stringify({ pid: successor.pid, url: "unusable URL" }))
  const kill = process.kill
  const signal = spyOn(process, "kill").mockImplementation((pid, name) => {
    if (pid === successor.pid && name === 0) {
      writeFileSync(registration, ready)
      throw Object.assign(new Error("not found"), { code: "ESRCH" })
    }
    return kill(pid, name)
  })
  try {
    const endpoint = await ensure({
      file: registration,
      command: fixture.command("record-start"),
      onStart: () => {
        throw new Error("recruitment used the previous registration")
      },
    })
    expect(endpoint.url).toBe(JSON.parse(ready).url)
    expect(successor.exitCode).toBeNull()
  } finally {
    signal.mockRestore()
  }
}
