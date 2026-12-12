import { NodeFileSystem } from "@effect/platform-node"
import { expect, test } from "bun:test"
import { Effect } from "effect"
import { readdir, rm } from "node:fs/promises"
import { PtyHandoff } from "../src/pty-handoff"
import { Service } from "../src/effect/service"
import { ensure, stop } from "../src/promise/service"
import type { EnsureOptions, EnsureReason, StopOptions } from "../src/service"
import { serviceFixture, stopSignal, stoppedExitCode } from "./fixture/service-fixture"
import { accelerate } from "./fixture/service-timing"

const effect = accelerate(Service.ensure)
const clients = [
  { name: "Promise", ensure: accelerate(ensure), stop },
  {
    name: "Effect",
    ensure: (options: EnsureOptions) => Effect.runPromise(effect(options).pipe(Effect.provide(NodeFileSystem.layer))),
    stop: (options: StopOptions) => Effect.runPromise(Service.stop(options).pipe(Effect.provide(NodeFileSystem.layer))),
  },
]

test("a malformed registration does not hide a valid PTY handoff", async () => {
  await using fixture = await serviceFixture()
  const file = fixture.registration
  const handoff = { directory: fixture.directory, instanceID: "test", ticket: "ticket", expiresAt: Date.now() + 30_000 }
  const source = { pid: 1, url: "http://localhost" }
  await Bun.write(file + ".pty-handoff", JSON.stringify({ source, handoff, expiresAt: handoff.expiresAt }))
  await Bun.write(file, "{}")
  expect((await PtyHandoff.environment(file)).OPENCODE_PTY_HANDOFF).toBe(JSON.stringify(handoff))
})

for (const client of clients) {
  test.each([500, 200])(
    `${client.name} stops PTY preparation when registration disappears during handoff (HTTP %i)`,
    async (status) => {
      await using fixture = await serviceFixture()
      const file = fixture.registration
      const posts: string[] = []
      using server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(request) {
          posts.push(new URL(request.url).pathname)
          await rm(file, { force: true })
          return Response.json({ handoff: null }, { status })
        },
      })
      await Bun.write(file, JSON.stringify({ pid: 2_147_483_647, url: server.url.toString() }))
      await client.stop({ file, pty: "handoff" })
      expect(posts).toEqual(["/api/experimental/persistent-pty/handoff"])
      expect(await readdir(fixture.directory)).toEqual([])
    },
  )

  test.each(["handoff", "shutdown"])(
    `${client.name} protects a same-URL successor before its registration is published on %s`,
    async (action) => {
      await using fixture = await serviceFixture()
      const file = fixture.registration
      const pid = 2_147_483_647
      const posts: string[] = []
      const terminals = ["shell"]
      using server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(request) {
          const url = new URL(request.url)
          const method = url.pathname.slice(url.pathname.lastIndexOf("/") + 1)
          posts.push(method)
          // The original server fails handoff, then the successor binds before service.json changes.
          if (method === "handoff" && action === "shutdown") return new Response(null, { status: 500 })
          if (request.headers.get("x-opencode-expected-pid") === String(pid))
            return Response.json({ _tag: "ConflictError", message: "owner changed" }, { status: 409 })
          terminals.length = 0
          return Response.json({ handoff: null })
        },
      })
      await Bun.write(file, JSON.stringify({ pid, url: server.url.toString() }))
      await client.stop({ file, pty: "handoff" })
      expect(posts).toEqual(action === "handoff" ? ["handoff"] : ["handoff", "shutdown"])
      expect(terminals).toEqual(["shell"])
      expect(await readdir(fixture.directory)).toEqual([])
    },
  )

  test.each([500, 200])(
    `${client.name} preserves a same-URL successor during PTY handoff (HTTP %i)`,
    async (status) => {
      await using fixture = await serviceFixture()
      const file = fixture.registration
      const original = { pid: 2_147_483_647, password: "original" }
      const successor = status === 500 ? { ...original, pid: original.pid - 1 } : { ...original, password: "successor" }
      const terminals = ["shell"]
      const posts: string[] = []
      let owner = original
      using server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(request): Promise<Response> {
          const path = new URL(request.url).pathname
          if (path === "/api/info")
            return Response.json({ pid: owner.pid, version: owner === original ? "old" : "new" })
          if (request.method === "POST") posts.push(path)
          if (path === "/api/experimental/persistent-pty/handoff") {
            // Switch owners before the old reply reaches the client, without racing to rebind the port.
            owner = successor
            await Bun.write(file, JSON.stringify({ ...owner, url: server.url.toString() }))
            return Response.json({ handoff: null }, { status })
          }
          if (path === "/api/experimental/persistent-pty/shutdown") terminals.length = 0
          return new Response()
        },
      })
      const url = server.url.toString()
      await Bun.write(file, JSON.stringify({ ...original, url }))

      const endpoint = await client.ensure({ file, version: "new", command: [] })
      expect(endpoint.auth?.password).toBe(successor.password)
      expect(posts).toEqual(["/api/experimental/persistent-pty/handoff"])
      expect(terminals).toEqual(["shell"])
      expect(await Bun.file(file + ".pty-handoff").exists()).toBe(false)
    },
  )

  for (const policy of [
    { name: "no version requirement", version: undefined },
    { name: "matching exact version", version: "test" },
    { name: "accepting version predicate", version: (version: string) => version === "test" },
  ]) {
    test(`${client.name} reconnect preserves a protocol-incompatible owner with ${policy.name}`, async () => {
      await using fixture = await serviceFixture()
      const owner = fixture.spawn("protocol")
      await fixture.waitForFile()
      const original = await Bun.file(fixture.registration).json()
      const starts: EnsureReason[] = []
      const options = {
        file: fixture.registration,
        version: policy.version,
        command: fixture.command("record-start"),
        onStart: (reason: EnsureReason) => starts.push(reason),
      }
      expect((await client.ensure(options)).url).toBe(original.url)

      // The same process remains alive. Only its health endpoint becomes unavailable.
      await Bun.write(fixture.registration + ".missing-health", "")
      const error = await client.ensure(options).catch((error: unknown) => error)
      expect(await Bun.file(fixture.registration + ".signal").exists()).toBe(false)
      expect(await Bun.file(fixture.registration + ".handoff-request").exists()).toBe(false)
      expect(await Bun.file(fixture.registration + ".started").exists()).toBe(false)
      expect(starts).toEqual([])
      expect(owner.exitCode).toBe(null)
      expect(await Bun.file(fixture.registration).json()).toEqual(original)
      expect(error).toBeInstanceOf(Error)
      if (!(error instanceof Error)) throw error
      expect(error.message).toContain("incompatible health protocol")

      await Bun.file(fixture.registration + ".missing-health").delete()
      expect((await client.ensure(options)).url).toBe(original.url)
      expect(owner.exitCode).toBe(null)
    })
  }

  test(`${client.name} can explicitly replace a protocol-incompatible owner with a nonmatching version`, async () => {
    await using fixture = await serviceFixture()
    const owner = fixture.spawn("protocol")
    await fixture.waitForFile()
    await Bun.write(fixture.registration + ".missing-health", "")
    const starts: EnsureReason[] = []
    const endpoint = await client.ensure({
      file: fixture.registration,
      version: "2.1.0-next.1",
      command: fixture.command("compatible"),
      onStart: (reason) => starts.push(reason),
    })
    const replacement = await Bun.file(fixture.registration).json()
    fixture.track(replacement.pid)

    expect(await owner.exited).toBe(stoppedExitCode)
    expect(await fixture.signal()).toBe(stopSignal)
    expect(await Bun.file(fixture.registration + ".handoff-request").exists()).toBe(true)
    expect(starts).toEqual(["version-mismatch"])
    expect(replacement.pid).not.toBe(owner.pid)
    expect(replacement.version).toBe("2.1.0-next.1")
    expect(endpoint.url).toBe(replacement.url)
  })

  test(`${client.name} can explicitly stop a protocol-incompatible owner`, async () => {
    await using fixture = await serviceFixture()
    const owner = fixture.spawn("protocol")
    await fixture.waitForFile()
    await Bun.write(fixture.registration + ".missing-health", "")

    await client.stop({ file: fixture.registration })
    expect(await owner.exited).toBe(stoppedExitCode)
    expect(await fixture.signal()).toBe(stopSignal)
    expect(await Bun.file(fixture.registration).exists()).toBe(false)
  })
}
