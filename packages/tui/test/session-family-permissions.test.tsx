import { expect, test } from "bun:test"
import { createTestRenderer } from "@opentui/core/testing"
import { Effect, FileSystem } from "effect"
import { Global } from "@opencode/util/global"
import { createEventStream, createFetch, directory, json } from "./fixture/tui-client"
import { tmpdir } from "./fixture/fixture"

test.each([
  { kind: "auto", owner: "ses_parent", width: 100 },
  { kind: "auto", owner: "ses_child", width: 100 },
  { kind: "auto", owner: "ses_sibling", width: 100 },
  { kind: "permission", owner: "ses_parent", width: 100 },
  { kind: "permission", owner: "ses_parent", width: 50 },
  { kind: "required", owner: "ses_child", width: 100 },
  { kind: "form", owner: "ses_parent", width: 100 },
  { kind: "form", owner: "ses_parent", width: 50 },
])("family blockers while viewing a child: %j", async (input) => {
  await using state = await tmpdir()
  const setup = await createTestRenderer({ width: input.width, height: 30, kittyKeyboard: true })
  await setup.renderer.setupTerminal()
  setup.renderer.start()
  const parent = {
    id: "ses_parent",
    title: "Parent session",
    projectID: "project",
    location: { directory },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, updated: 0 },
  }
  const child = { ...parent, id: "ses_child", title: "Child session", parentID: parent.id }
  const sibling = { ...child, id: "ses_sibling", title: "Sibling session" }
  const replies: { sessionID: string; body: unknown }[] = []
  const events = createEventStream()
  const calls = createFetch(async (url, request) => {
    if (url.pathname === "/api/session")
      return json({ data: url.searchParams.get("parentID") === parent.id ? [child, sibling] : [], cursor: {} })
    const info = [parent, child, sibling].find((info) => url.pathname === `/api/session/${info.id}`)
    if (info) return json({ data: info })
    if (/\/permission\/per_family\/reply$/.test(url.pathname)) {
      replies.push({ sessionID: url.pathname.split("/")[3], body: await request.json() })
      return new Response(null, { status: 204 })
    }
    if (/\/permission$/.test(url.pathname) || /\/inbox$/.test(url.pathname)) return json({ data: [] })
    if (/\/message$/.test(url.pathname))
      return json({
        data: [
          {
            id: "msg_child",
            type: "user",
            text: url.pathname.includes(parent.id) ? "Parent transcript" : "Child transcript",
            time: { created: 0 },
          },
        ],
        cursor: {},
      })
    return undefined
  }, events)
  const server = Bun.serve({ port: 0, idleTimeout: 0, fetch: (request) => calls.fetch(request) })
  const { run } = await import("../src/app")
  const task = Effect.runPromise(
    run({
      app: { name: "test", version: "test", channel: "test" },
      server: { endpoint: { url: server.url.toString() } },
      config: { get: async () => ({ animations: false, tabs: { mode: "off" } }), update: async () => ({}) },
      packages: { prepare: async () => ({ directory: "" }) },
      terminalHandoff: async () => ({ renderer: setup.renderer, mode: "dark", complete: () => {} }),
      args: { sessionID: child.id, auto: input.kind !== "permission" },
      log: () => {},
    }).pipe(Effect.provide(Global.layerWith({ state: state.path })), Effect.provide(FileSystem.layerNoop({}))),
  )
  try {
    await setup.waitForFrame((frame) => frame.includes("Child transcript"))
    const ask = () => {
      if (input.kind === "form") {
        events.emit({
          id: "evt_form",
          created: 1,
          type: "form.created",
          location: { directory },
          data: {
            form: {
              id: "form_parent",
              sessionID: parent.id,
              title: "Parent question",
              fields: [{ type: "string", key: "answer", title: "Answer", required: true }],
            },
          },
        })
        return
      }
      events.emit({
        id: "evt_permission",
        created: 1,
        type: "permission.asked",
        data: {
          id: "per_family",
          sessionID: input.owner,
          action: "bash",
          resources: ["bun test"],
          ...(input.kind === "required" ? { metadata: { required: true } } : {}),
        },
      })
    }
    ask()
    if (input.kind === "auto") {
      await setup.waitFor(() => replies.length === 1)
      expect(replies).toEqual([{ sessionID: input.owner, body: { decision: "once" } }])
      expect(setup.captureCharFrame()).toContain("Child transcript")
      expect(setup.captureCharFrame()).not.toContain("Parent is waiting for you")
      return
    }
    await setup.waitForFrame((frame) => frame.includes("Parent is waiting for you"))
    expect(replies).toEqual([])
    events.emit(
      input.kind === "form"
        ? { id: "evt_cancelled", created: 2, type: "form.cancelled", data: { sessionID: parent.id, id: "form_parent" } }
        : {
            id: "evt_cancelled",
            created: 2,
            type: "permission.cancelled",
            data: { sessionID: input.owner, requestID: "per_family" },
          },
    )
    await setup.waitForFrame((frame) => !frame.includes("Parent is waiting for you"))
    ask()
    await setup.waitForFrame((frame) => frame.includes("Parent is waiting for you"))
  } finally {
    if (!setup.renderer.isDestroyed) setup.renderer.destroy()
    await task.finally(() => server.stop(true))
  }
})

test("a missing parent is read once while viewing its child", async () => {
  await using state = await tmpdir()
  const setup = await createTestRenderer({ width: 100, height: 30, kittyKeyboard: true })
  await setup.renderer.setupTerminal()
  setup.renderer.start()
  const child = {
    id: "ses_child",
    title: "Child session",
    parentID: "ses_parent",
    projectID: "project",
    location: { directory },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, updated: 0 },
  }
  const parentReads: string[] = []
  const events = createEventStream()
  const calls = createFetch(async (url) => {
    if (url.pathname === "/api/session/ses_parent" || url.searchParams.get("parentID") === "ses_parent") {
      parentReads.push(url.pathname + url.search)
      return json({ name: "NotFoundError", data: { message: "Session not found" } }, { status: 404 })
    }
    if (url.pathname === "/api/session") return json({ data: [], cursor: {} })
    if (url.pathname === `/api/session/${child.id}`) return json({ data: child })
    if (/\/permission$/.test(url.pathname) || /\/inbox$/.test(url.pathname)) return json({ data: [] })
    if (/\/message$/.test(url.pathname))
      return json({
        data: [{ id: "msg_child", type: "user", text: "Child transcript", time: { created: 0 } }],
        cursor: {},
      })
    return undefined
  }, events)
  const server = Bun.serve({ port: 0, idleTimeout: 0, fetch: (request) => calls.fetch(request) })
  const { run } = await import("../src/app")
  const task = Effect.runPromise(
    run({
      app: { name: "test", version: "test", channel: "test" },
      server: { endpoint: { url: server.url.toString() } },
      config: { get: async () => ({ animations: false, tabs: { mode: "off" } }), update: async () => ({}) },
      packages: { prepare: async () => ({ directory: "" }) },
      terminalHandoff: async () => ({ renderer: setup.renderer, mode: "dark", complete: () => {} }),
      args: { sessionID: child.id, auto: true },
      log: () => {},
    }).pipe(Effect.provide(Global.layerWith({ state: state.path })), Effect.provide(FileSystem.layerNoop({}))),
  )
  try {
    await setup.waitForFrame((frame) => frame.includes("Child transcript"))
    await setup.waitFor(() => parentReads.length > 0)
    await Bun.sleep(300)
    expect(parentReads).toEqual(["/api/session/ses_parent"])
  } finally {
    if (!setup.renderer.isDestroyed) setup.renderer.destroy()
    await task.finally(() => server.stop(true))
  }
})
