import { expect, test } from "bun:test"
import { OpenCode } from "@opencode/client"
import { Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import path from "node:path"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { waitForPluginActivation } from "../src/services/plugin-startup"
import { OPENCODE_VERSION } from "../src/version"
import { isolatedEnv } from "./fixture/environment"

const active = {
  id: "opencode.config.agent",
  source: { type: "builtin" },
  features: { server: true },
  state: { status: "active" },
}

test.each([
  { route: "/api/skill", operation: "skill.list", data: [{ id: "probe" }] },
  {
    route: "/api/experimental/skill/discovery",
    operation: "experimental.skill.discovery",
    data: { sources: [], rejected: [], plugins: [] },
  },
  { route: "/api/agent/probe", data: { id: "probe" } },
  { route: "/api/mcp", data: [{ name: "probe" }] },
  { route: "/api/mcp/resource", data: { servers: { probe: [] } } },
  { route: "/api/experimental/voice/models", operation: "experimental.voice.models", global: true, data: [] },
  { route: "/api/agent/probe", probeError: true, data: { id: "probe" } },
])("api readiness for %j", async (input) => {
  await using root = await tmpdir()
  const directory = path.join(root.path, "fixture workspace")
  const location = { directory }
  const directoryHeader = encodeURIComponent(directory)
  const probes: { query: string | null; header: string | null }[] = []
  const requests: string[] = []
  using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      requests.push(url.pathname)
      if (url.pathname === "/api/info") {
        return Response.json({ version: OPENCODE_VERSION, pid: process.pid, urls: [] })
      }
      if (url.pathname === "/openapi.json") {
        return Response.json({ paths: { [input.route]: { get: { operationId: input.operation } } } })
      }
      if (url.pathname === "/api/plugin") {
        probes.push({
          query: url.searchParams.get("location[directory]"),
          header: request.headers.get("x-opencode-directory"),
        })
        if (input.probeError) return new Response(null, { status: 503 })
        // Exercise the cold response and the transition without booting real plugins under a wall-clock deadline.
        return Response.json({ location, data: probes.length === 1 ? [] : [active] })
      }
      if (url.pathname === input.route) {
        if (!input.global && !input.probeError && probes.length < 2) return Response.json({ location, data: [] })
        return Response.json(input.global ? { data: input.data } : { location, data: input.data })
      }
      return new Response(null, { status: 404 })
    },
  })
  const args = input.operation ? [input.operation] : ["GET", input.route]
  if (!input.global) {
    args.push(
      ...(input.operation
        ? ["--param", `location[directory]=${directory}`]
        : ["--header", `x-opencode-directory:${directoryHeader}`]),
    )
  }
  const child = Bun.spawn(
    [
      process.execPath,
      "run",
      path.join(import.meta.dir, "../src/index.ts"),
      "api",
      ...args,
      "--server",
      server.url.href,
    ],
    { cwd: root.path, env: isolatedEnv(root.path), stdin: "ignore", stdout: "pipe", stderr: "pipe" },
  )
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  expect(stderr).toBe("")
  expect(code).toBe(0)
  expect(JSON.parse(stdout)).toEqual(input.global ? { data: input.data } : { location, data: input.data })
  const expected = input.operation ? { query: directory, header: null } : { query: null, header: directoryHeader }
  expect(probes).toEqual(input.global ? [] : input.probeError ? [expected] : [expected, expected])
  expect(requests.at(-1)).toBe(input.route)
})

it.effect("reports a plugin activation timeout when the inventory stays empty", () =>
  Effect.gen(function* () {
    const client = OpenCode.make({
      baseUrl: "http://fixture",
      fetch: Object.assign(async () => Response.json({ location: { directory: "/fixture" }, data: [] }), {
        preconnect: fetch.preconnect,
      }),
    })
    const poll = yield* waitForPluginActivation(client).pipe(Effect.forkChild({ startImmediately: true }))
    yield* TestClock.adjust("5 seconds")
    expect(yield* Fiber.join(poll)).toBe("timed-out")
  }),
)
