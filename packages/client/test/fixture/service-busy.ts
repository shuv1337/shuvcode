import { expect } from "bun:test"
import { renameSync } from "node:fs"
import type { Endpoint, EnsureOptions, EnsureReason } from "../../src/service"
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
      `Background service at ${info.url} (pid ${existing.pid}) is not responding; it was left running. ` +
        "Run `shuvcode service restart` to replace it, or pass --server.",
    )
  } else {
    await expect(endpoint).rejects.toThrow("Background server version does not match this client")
  }

  expect((await Bun.file(registration + ".requests").text()).trim().split("\n")).toHaveLength(
    mode === "hanging" ? 5 : 4,
  )
  expect(starts).toEqual([])
  expect(await Bun.file(registration + ".started").exists()).toBe(false)
  expect(existing.exitCode).toBeNull()
  expect(await fixture.signal()).toBeUndefined()
  expect(await Bun.file(registration).text()).toBe(original)
  expect(await Bun.file(registration + ".pty-handoff").text()).toBe(sidecar)
}
