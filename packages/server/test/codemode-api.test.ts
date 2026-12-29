import { expect } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Bus } from "@opencode/core/bus"
import { CodeModeApi } from "@opencode/core/codemode/api"
import { CodeModeTool } from "@opencode/core/codemode/tool"
import { Database } from "@opencode/core/database/database"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Permission } from "@opencode/core/permission"
import { Plugin } from "@opencode/core/plugin"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionInbox } from "@opencode/core/session/inbox"
import { Tool } from "@opencode/core/tool"
import { Agent } from "@opencode/schema/agent"
import { SessionMessage } from "@opencode/schema/session-message"
import { Context, Effect, Layer, Option, Schema } from "effect"
import { HttpEffect, HttpRouter, HttpServer } from "effect/http"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { noToolCalls } from "../../core/test/lib/tool"
import type { HttpServerRequest } from "effect/http"
import { authorizedRequest } from "../src/middleware/authorization"
import { createRoutes } from "../src/routes"

const startApp = (root: string, options: { content?: string; noExecution?: boolean } = {}) =>
  Effect.gen(function* () {
    const app = yield* Layer.build(
      createRoutes(
        {
          app: { version: "test-version" },
          database: { path: ":memory:" },
          config: {
            project: false,
            directory: root,
            ...(options.content === undefined ? {} : { content: options.content }),
          },
          models: { fetch: false },
          fs: { filewatcher: false },
          password: "secret",
        },
        () => [],
        options.noExecution ? [SessionExecution.node.replace(SessionExecution.noopLayer)] : [],
      ).pipe(Layer.provide(HttpServer.layerServices)),
    )
    const handler = Context.get(app, HttpRouter.HttpRouter).asHttpEffect().pipe(HttpEffect.toWebHandlerWith(app))
    const locations = Context.get(app, LocationServiceMap.Service)
    const headers = {
      "content-type": "application/json",
      authorization: `Basic ${btoa("opencode:secret")}`,
    }
    const http = (input: string, init?: RequestInit) => Effect.promise(() => handler(new Request(input, init)))
    const createSession = Effect.fnUntraced(function* (body: Record<string, unknown>) {
      const response = yield* http("http://opencode.local/api/session", {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      })
      expect(response.status).toBe(200)
      const decoded = Schema.decodeUnknownSync(Schema.Struct({ data: Session.Info }))(
        yield* Effect.promise(() => response.json()),
      )
      return decoded.data
    })
    const readSession = Effect.fnUntraced(function* (id: Session.ID) {
      const response = yield* http(`http://opencode.local/api/session/${id}`, { headers })
      expect(response.status).toBe(200)
      return Schema.decodeUnknownSync(Schema.Struct({ data: Session.Info }))(
        yield* Effect.promise(() => response.json()),
      ).data
    })
    const provideLocation = (directory: string) =>
      locations.get(Location.Ref.make({ directory: AbsolutePath.make(directory) }))
    const activatePlugins = (directory: string) =>
      Plugin.awaitActivation.pipe(Effect.provide(provideLocation(directory)))
    const runCode = (input: { code: string; sessionID: Session.ID; agent: Agent.ID; directory: string }) =>
      Effect.gen(function* () {
        const permission = yield* Permission.Service
        const api = Context.make(CodeModeApi.Service, Context.get(app, CodeModeApi.Service)).pipe(
          Context.add(Location.Service, yield* Location.Service),
        )
        return yield* CodeModeTool.create({
          inventory: { tools: new Map() },
          mode: CodeModeTool.plain,
          executeTool: () => Effect.die("The program calls no tools."),
          permission,
          api,
        }).execute(
          { code: input.code },
          {
            sessionID: input.sessionID,
            agent: input.agent,
            messageID: SessionMessage.ID.create(),
            id: Tool.CallID.make("call_opencode_api"),
            progress: () => Effect.void,
            tool: noToolCalls,
          },
        )
      }).pipe(Effect.provide(provideLocation(input.directory)))
    const addMessage = (sessionID: Session.ID) =>
      Effect.gen(function* () {
        const sessions = Context.get(app, Session.Service)
        const database = Context.get(app, Database.Service)
        const bus = Context.get(app, Bus.Service)
        const inbox = yield* SessionInbox.make().pipe(
          Effect.provideService(Database.Service, database),
          Effect.provideService(Bus.Service, bus),
        )
        yield* sessions.prompt({ sessionID, text: "history", resume: false })
        yield* SessionInbox.promote(database.db, bus, sessionID, "steer").pipe(
          Effect.provideService(SessionInbox.Service, inbox),
        )
      })
    return {
      app,
      handler,
      locations,
      headers,
      http,
      createSession,
      readSession,
      provideLocation,
      activatePlugins,
      runCode,
      addMessage,
    }
  })

it.live("sends Code Mode opencode:// requests to the server's own router with the server's credential", () =>
  Effect.gen(function* () {
    const root = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-codemode-api-")))
    const directory = path.join(root.path, "project")
    yield* Effect.promise(() => fs.mkdir(directory))
    const app = yield* Layer.build(
      createRoutes({
        app: { version: "test-version" },
        database: { path: ":memory:" },
        config: { project: false, directory: root.path },
        models: { fetch: false },
        fs: { filewatcher: false },
        password: "secret",
      }).pipe(Layer.provide(HttpServer.layerServices)),
    )
    const handler = Context.get(app, HttpRouter.HttpRouter).asHttpEffect().pipe(HttpEffect.toWebHandlerWith(app))
    expect((yield* Effect.promise(() => handler(new Request("http://opencode.local/api/info")))).status).toBe(401)

    const created = yield* Effect.promise(() =>
      handler(
        new Request("http://opencode.local/api/session", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Basic ${btoa("opencode:secret")}` },
          // opencode:// asks under opencode_api, so the session allows it without a prompt.
          body: JSON.stringify({
            location: { directory },
            permissions: [{ action: "*", resource: "*", effect: "allow" }],
          }),
        }),
      ).then((response) => response.json()),
    )
    const parent = Schema.decodeUnknownSync(Schema.Struct({ data: Session.Info }))(created).data
    const locations = Context.get(app, LocationServiceMap.Service)
    const result = yield* Effect.gen(function* () {
      const permission = yield* Permission.Service
      const api = Context.make(CodeModeApi.Service, Context.get(app, CodeModeApi.Service)).pipe(
        Context.add(Location.Service, yield* Location.Service),
      )
      return yield* CodeModeTool.create({
        inventory: { tools: new Map() },
        mode: CodeModeTool.plain,
        executeTool: () => Effect.die("The program calls no tools."),
        permission,
        api,
      }).execute(
        {
          code: `const info = await (await fetch("opencode:///api/info")).json()
            const location = await (await fetch("opencode:///api/location")).json()
            const child = await (await fetch("opencode:///api/session", {
              method: "POST",
              body: JSON.stringify({ title: "child", parentID: sessionID }),
            })).json()
            return [info.version, location.directory, child.data.title, child.data.parentID]`,
        },
        {
          sessionID: parent.id,
          agent: Agent.ID.make("build"),
          messageID: SessionMessage.ID.create(),
          id: Tool.CallID.make("call_opencode_api"),
          progress: () => Effect.void,
          tool: noToolCalls,
        },
      )
    }).pipe(Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(directory) }))))

    expect(result.output.error, result.output.output).toBeUndefined()
    expect(JSON.parse(result.output.output)).toEqual(["test-version", directory, "child", parent.id])

    // The router-level gate blocks disallowed routes and normalization bypasses for internal callers only.
    const internal = Context.get(app, CodeModeApi.Service)
    const internalHeaders = { [CodeModeApi.sessionHeader]: parent.id }
    expect(CodeModeApi.allowsRoute("POST", "/api/experimental/session/:sessionID/prompt/:inboxID/fence")).toBe(true)
    expect((yield* internal.fetch(new Request("http://opencode.local/api/info"))).status).toBe(403)
    expect(
      (yield* internal.fetch(
        new Request("http://opencode.local/api/info", {
          headers: { [CodeModeApi.sessionHeader]: "not-a-session" },
        }),
      )).status,
    ).toBe(403)
    const blocked = [
      ["POST", "/api/experimental/mcp/fixture/matches"],
      ["GET", "/api/credential"],
      ["POST", "/api/pair"],
      ["POST", "/api/experimental/generate"],
      ["GET", "/openapi.json"],
      ["GET", "/api/credential;foo"],
      ["GET", "/api//credential"],
      ["GET", "/api/credential/"],
      ["GET", "/api/CREDENTIAL"],
      ["GET", "/api/%63redential"],
      ["HEAD", "/api/credential"],
      ["HEAD", "/api/info"],
      ["GET", "/api/SESSION"],
      ["GET", "/api/session/ACTIVE"],
      ["GET", "/api/vcs/STATUS"],
    ] as const
    for (const [method, target] of blocked) {
      const response = yield* internal.fetch(
        new Request(`http://opencode.local${target}`, { method, headers: internalHeaders }),
      )
      expect(response.status, `${method} ${target}`).toBe(403)
    }
    expect(
      (yield* internal.fetch(
        new Request("http://opencode.local/api/info", { method: "OPTIONS", headers: internalHeaders }),
      )).status,
    ).toBe(404)
    expect(
      (yield* internal.fetch(
        new Request(`http://opencode.local/api/session/${parent.id}`, { headers: internalHeaders }),
      )).status,
    ).toBe(200)
    // `??auth_token=` is key `?auth_token` (matching URL.searchParams), so it must not override the injected credential.
    expect(
      (yield* internal.fetch(
        new Request("http://opencode.local/api/info??auth_token=bad", { headers: internalHeaders }),
      )).status,
    ).toBe(200)
    expect(
      (yield* Effect.promise(() =>
        handler(new Request(`http://opencode.local/api/info??auth_token=${btoa("opencode:secret")}`)),
      )).status,
    ).toBe(401)
    // A `?auth_token=` inside a `#` fragment must not be parsed as a query parameter by direct callers.
    expect(
      yield* authorizedRequest(
        { url: `/api/info#?auth_token=${btoa("opencode:secret")}`, headers: {} } as HttpServerRequest.HttpServerRequest,
        { username: "opencode", password: Option.some("secret") },
      ),
    ).toBe(false)
    // A pre-aborted signal passed directly to CodeModeApi.Service.fetch rejects with AbortError instead of dispatching.
    const aborted = yield* internal
      .fetch(
        new Request("http://opencode.local/api/info", {
          headers: internalHeaders,
          signal: AbortSignal.abort(),
        }),
      )
      .pipe(Effect.exit)
    expect(aborted._tag).toBe("Failure")

    // External HTTP callers remain unrestricted and cannot spoof the internal calling-session context.
    const authHeader = { authorization: `Basic ${btoa("opencode:secret")}` }
    expect(
      (yield* Effect.promise(() =>
        handler(new Request("http://opencode.local/api/credential", { headers: authHeader })),
      )).status,
    ).toBe(200)
    expect(
      (yield* Effect.promise(() => handler(new Request("http://opencode.local/api/INFO", { headers: authHeader }))))
        .status,
    ).toBe(200)
    const spoofed = yield* Effect.promise(() =>
      handler(
        new Request("http://opencode.local/api/session", {
          method: "POST",
          headers: {
            ...authHeader,
            "content-type": "application/json",
            [CodeModeApi.sessionHeader]: parent.id,
          },
          body: JSON.stringify({ title: "external", location: { directory }, permissions: [] }),
        }),
      ),
    )
    expect(spoofed.status).toBe(200)
    expect(
      Schema.decodeUnknownSync(Schema.Struct({ data: Session.Info }))(yield* Effect.promise(() => spoofed.json())).data
        .permissions,
    ).toEqual([])
  }),
)

it.live("keeps opencode:// session creation and forks within the calling session's permissions", () =>
  Effect.gen(function* () {
    const root = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-codemode-perms-")))
    const directory = path.join(root.path, "project")
    const other = path.join(root.path, "other")
    yield* Effect.promise(() => Promise.all([fs.mkdir(directory), fs.mkdir(other)]))
    const server = yield* startApp(root.path)
    const denied = [{ action: "shell", resource: "*", effect: "deny" as const }]
    const rootSession = yield* server.createSession({
      location: { directory },
      permissions: [{ action: "*", resource: "*", effect: "allow" }],
    })
    const caller = yield* server.createSession({
      location: { directory },
      agent: "build",
      permissions: [{ action: "opencode_api", resource: "*", effect: "allow" }, ...denied],
    })
    yield* server.activatePlugins(directory)
    yield* server.addMessage(rootSession.id)
    yield* server.addMessage(caller.id)

    const result = yield* server.runCode({
      sessionID: caller.id,
      agent: Agent.ID.make("build"),
      directory,
      code: `
        const results = {}
        const create = async (name, init) => {
          try {
            const response = await fetch("opencode:///api/session", init)
            const json = await response.json()
            results[name] = response.ok ? json.data : { status: response.status, message: json.message }
          } catch (error) {
            results[name] = { error: error.message }
          }
        }
        await create("none", { method: "POST" })
        await create("empty", { method: "POST", body: "" })
        await create("null", { method: "POST", body: null })
        await create("blank", { method: "POST", body: "{}" })
        await create("plain", {
          method: "POST",
          headers: { "content-type": "text/plain" },
          body: JSON.stringify({ title: "plain" }),
        })
        await create("cross", {
          method: "POST",
          body: JSON.stringify({ title: "cross", location: { directory: ${JSON.stringify(other)} } }),
        })
        await create("explicitParent", {
          method: "POST",
          body: JSON.stringify({ title: "explicit", parentID: sessionID }),
        })
        await create("spoofParent", {
          method: "POST",
          body: JSON.stringify({ title: "spoof", parentID: ${JSON.stringify(rootSession.id)} }),
        })
        await create("nullParent", { method: "POST", body: JSON.stringify({ parentID: null }) })
        await create("permissions", { method: "POST", body: JSON.stringify({ permissions: [] }) })
        await create("reuseRootID", {
          method: "POST",
          body: JSON.stringify({ id: ${JSON.stringify(rootSession.id)} }),
        })
        const forkRootResponse = await fetch(
          "opencode:///api/session/${rootSession.id}/fork",
          { method: "POST", body: "{}" },
        )
        const forkRootBody = await forkRootResponse.json()
        results.forkRoot = { status: forkRootResponse.status, message: forkRootBody.message }
        const forkOwnResponse = await fetch("opencode:///api/session/" + sessionID + "/fork", {
          method: "POST",
          body: "{}",
        })
        const forkOwnBody = await forkOwnResponse.json()
        results.forkOwn = forkOwnResponse.ok
          ? forkOwnBody.data
          : { status: forkOwnResponse.status, message: forkOwnBody.message }
        return results
      `,
    })
    expect(result.output.error, result.output.output).toBeUndefined()
    type Created = {
      id?: string
      parentID?: string
      title?: string
      permissions?: ReadonlyArray<{ action: string; resource: string; effect: string }>
      location?: { directory: string }
      fork?: { sessionID: string }
      status?: number
      message?: string
      error?: string
    }
    const results = JSON.parse(result.output.output) as Record<string, Created>
    const accepted = ["none", "empty", "null", "blank", "plain", "cross", "explicitParent"]
    for (const name of accepted) {
      const created = results[name]!
      expect(created.id, name).toBeString()
      expect(created.parentID, name).toBe(caller.id)
      expect(created.location?.directory, name).toBe(directory)
      expect(created.permissions, name).toEqual(
        expect.arrayContaining([{ action: "shell", resource: "*", effect: "deny" }]),
      )
    }
    expect(results.plain?.title).toBe("plain")
    expect(results.cross?.title).toBe("cross")
    expect(results.explicitParent?.title).toBe("explicit")
    expect(results.spoofParent?.error).toContain("another parent")
    expect(results.nullParent?.error).toContain("another parent")
    expect(results.permissions?.error).toContain("cannot set session permissions")
    expect(results.reuseRootID?.status).toBe(400)
    expect(results.reuseRootID?.message).toContain("reuse an existing session")
    expect(results.forkRoot?.status).toBe(400)
    expect(results.forkRoot?.message).toContain("wider permissions")
    expect(results.forkOwn?.id).toBeString()
    expect(results.forkOwn?.fork?.sessionID).toBe(caller.id)
    expect(results.forkOwn?.permissions).toEqual(
      expect.arrayContaining([{ action: "shell", resource: "*", effect: "deny" }]),
    )

    const childID = Session.ID.make(results.blank!.id!)
    const permissions = yield* Effect.gen(function* () {
      const permission = yield* Permission.Service
      const source = {
        type: "tool" as const,
        messageID: SessionMessage.ID.create(),
        id: Tool.CallID.make("call_inherited_permission"),
      }
      const blocked = yield* permission
        .assert({
          sessionID: childID,
          agent: Agent.ID.make("build"),
          action: "shell",
          resources: ["echo denied"],
          source,
        })
        .pipe(Effect.flip)
      yield* permission.assert({
        sessionID: childID,
        agent: Agent.ID.make("build"),
        action: "opencode_api",
        resources: ["POST /api/session/{sessionID}/prompt"],
        source,
      })
      return blocked
    }).pipe(Effect.provide(server.provideLocation(directory)))
    expect(permissions).toMatchObject({ _tag: "Permission.BlockedError", permission: "shell" })
  }),
)

it.live("requires trailing deny-only suffixes instead of comparing action globs", () =>
  Effect.gen(function* () {
    const root = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-codemode-deny-")))
    const directory = path.join(root.path, "project")
    yield* Effect.promise(() => fs.mkdir(directory))
    const server = yield* startApp(root.path, { noExecution: true })
    yield* server.activatePlugins(directory)
    const allowApi = { action: "opencode_api", resource: "*", effect: "allow" as const }
    const denyShell = { action: "shell", resource: "*", effect: "deny" as const }
    const rootSession = yield* server.createSession({
      location: { directory },
      permissions: [{ action: "*", resource: "*", effect: "allow" }],
    })
    const caller = yield* server.createSession({
      location: { directory },
      agent: "build",
      permissions: [allowApi, denyShell],
    })
    const inherited = yield* server.createSession({ parentID: caller.id, agent: "build" })
    const inheritedDenies = inherited.permissions?.filter((rule) => rule.effect === "deny") ?? []
    expect(inheritedDenies).toEqual(expect.arrayContaining([denyShell]))
    const childAllowed = yield* server.createSession({
      parentID: caller.id,
      agent: "build",
      permissions: [allowApi, ...inheritedDenies],
    })
    const grandchildAllowed = yield* server.createSession({
      parentID: childAllowed.id,
      agent: "build",
      permissions: [allowApi, { action: "sh*", resource: "echo *", effect: "allow" }, ...inheritedDenies],
    })
    const childActionGlob = yield* server.createSession({
      parentID: caller.id,
      agent: "build",
      permissions: [allowApi, ...inheritedDenies, { action: "sh*", resource: "echo *", effect: "allow" }],
    })
    const childShellGlob = yield* server.createSession({
      parentID: caller.id,
      agent: "build",
      permissions: [allowApi, ...inheritedDenies, { action: "shell", resource: "echo *", effect: "allow" }],
    })
    const childMissingExact = yield* server.createSession({
      parentID: caller.id,
      agent: "build",
      permissions: [
        allowApi,
        ...inheritedDenies.filter((rule) => rule.action !== "shell"),
        { action: "shell", resource: "echo *", effect: "deny" },
      ],
    })
    const sibling = yield* server.createSession({
      location: { directory },
      agent: "build",
      permissions: [allowApi, denyShell],
    })

    const result = yield* server.runCode({
      sessionID: caller.id,
      agent: Agent.ID.make("build"),
      directory,
      code: `
        const prompt = async (id) => {
          const response = await fetch("opencode:///api/session/" + id + "/prompt", {
            method: "POST",
            body: JSON.stringify({ text: "hi", resume: false }),
          })
          const json = await response.json().catch(() => undefined)
          return { status: response.status, message: json?.message }
        }
        return {
          own: await prompt(sessionID),
          allowed: await prompt(${JSON.stringify(childAllowed.id)}),
          grandchild: await prompt(${JSON.stringify(grandchildAllowed.id)}),
          actionGlob: await prompt(${JSON.stringify(childActionGlob.id)}),
          shellGlob: await prompt(${JSON.stringify(childShellGlob.id)}),
          missingExact: await prompt(${JSON.stringify(childMissingExact.id)}),
          sibling: await prompt(${JSON.stringify(sibling.id)}),
          root: await prompt(${JSON.stringify(rootSession.id)}),
        }
      `,
    })
    expect(result.output.error, result.output.output).toBeUndefined()
    const results = JSON.parse(result.output.output) as Record<string, { status: number; message?: string }>
    for (const allowed of ["own", "allowed", "grandchild", "sibling"]) {
      expect(results[allowed]?.status, allowed).toBeLessThan(300)
    }
    for (const blocked of ["actionGlob", "shellGlob", "missingExact", "root"]) {
      expect(results[blocked]?.status, blocked).toBe(400)
      expect(results[blocked]?.message, blocked).toContain("wider permissions")
    }

    // A deny followed by an allow has no trailing deny-only suffix, so both forms are rejected.
    const denyEdit = { action: "edit", resource: "*", effect: "deny" as const }
    const denyAll = { action: "*", resource: "*", effect: "deny" as const }
    const editCaller = yield* server.createSession({
      location: { directory },
      agent: "build",
      permissions: [denyEdit, allowApi],
    })
    const editChild = yield* server.createSession({
      parentID: editCaller.id,
      agent: "build",
      permissions: [denyEdit, { action: "edit", resource: "~/.opencode/plan/*", effect: "allow" }],
    })
    const allCaller = yield* server.createSession({
      location: { directory },
      agent: "build",
      permissions: [denyAll, allowApi],
    })
    const allChild = yield* server.createSession({
      parentID: allCaller.id,
      agent: "build",
      permissions: [denyAll, { action: "edit", resource: "*", effect: "allow" }],
    })
    const editResult = yield* server.runCode({
      sessionID: editCaller.id,
      agent: Agent.ID.make("build"),
      directory,
      code: `
        const response = await fetch("opencode:///api/session/${editChild.id}/prompt", {
          method: "POST",
          body: JSON.stringify({ text: "hi", resume: false }),
        })
        const json = await response.json().catch(() => undefined)
        return { status: response.status, message: json?.message }
      `,
    })
    const allResult = yield* server.runCode({
      sessionID: allCaller.id,
      agent: Agent.ID.make("build"),
      directory,
      code: `
        const response = await fetch("opencode:///api/session/${allChild.id}/prompt", {
          method: "POST",
          body: JSON.stringify({ text: "hi", resume: false }),
        })
        const json = await response.json().catch(() => undefined)
        return { status: response.status, message: json?.message }
      `,
    })
    expect(editResult.output.error, editResult.output.output).toBeUndefined()
    expect(allResult.output.error, allResult.output.output).toBeUndefined()
    expect(JSON.parse(editResult.output.output)).toMatchObject({
      status: 400,
      message: expect.stringContaining("wider permissions"),
    })
    expect(JSON.parse(allResult.output.output)).toMatchObject({
      status: 400,
      message: expect.stringContaining("wider permissions"),
    })
  }),
)

it.live("inherits default-agent denies and checks resolved agent denies on descendants", () =>
  Effect.gen(function* () {
    const root = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-codemode-default-")))
    const directory = path.join(root.path, "project")
    yield* Effect.promise(() => fs.mkdir(directory))
    const server = yield* startApp(root.path, {
      content: JSON.stringify({ default_agent: "plan" }),
      noExecution: true,
    })
    const parent = yield* server.createSession({ location: { directory } })
    expect(parent.agent).toBeUndefined()
    yield* server.activatePlugins(directory)
    const child = yield* server.createSession({ parentID: parent.id, agent: "build" })
    expect(child.agent).toBe(Agent.ID.make("build"))
    expect(child.permissions).toEqual(
      expect.arrayContaining([
        { action: "edit", resource: "*", effect: "deny" },
        { action: "opencode_api", resource: "*", effect: "deny" },
      ]),
    )
    expect(child.permissions?.some((rule) => rule.effect === "ask")).toBe(false)
    const tail = []
    for (let index = (child.permissions?.length ?? 0) - 1; index >= 0; index--) {
      const rule = child.permissions![index]!
      if (rule.effect !== "deny") break
      tail.push(rule)
    }
    expect(tail).toEqual(
      expect.arrayContaining([
        { action: "edit", resource: "*", effect: "deny" },
        { action: "opencode_api", resource: "*", effect: "deny" },
      ]),
    )

    // A plan session that explicitly allows opencode_api can still use it, and its descendants inherit plan's denies.
    const planCaller = yield* server.createSession({
      location: { directory },
      agent: "plan",
      permissions: [{ action: "opencode_api", resource: "*", effect: "allow" }],
    })
    const externalChild = yield* server.createSession({
      parentID: planCaller.id,
      agent: "build",
      permissions: [{ action: "opencode_api", resource: "*", effect: "allow" }],
    })
    const result = yield* server.runCode({
      sessionID: planCaller.id,
      agent: Agent.ID.make("plan"),
      directory,
      code: `
        const created = await (await fetch("opencode:///api/session", {
          method: "POST",
          body: JSON.stringify({ title: "plan child" }),
        })).json()
        const promptChild = await fetch("opencode:///api/session/" + created.data.id + "/prompt", {
          method: "POST",
          body: JSON.stringify({ text: "child", resume: false }),
        })
        const promptWide = await fetch("opencode:///api/session/${externalChild.id}/prompt", {
          method: "POST",
          body: JSON.stringify({ text: "wide", resume: false }),
        })
        const wideBody = await promptWide.json()
        return {
          created: created.data,
          childPrompt: { status: promptChild.status },
          widePrompt: { status: promptWide.status, message: wideBody.message },
        }
      `,
    })
    expect(result.output.error, result.output.output).toBeUndefined()
    const outcome = JSON.parse(result.output.output) as {
      created: { id: string; permissions?: Array<{ action: string; resource: string; effect: string }> }
      childPrompt: { status: number }
      widePrompt: { status: number; message?: string }
    }
    expect(outcome.childPrompt.status).toBeLessThan(300)
    expect(outcome.widePrompt.status).toBe(400)
    expect(outcome.widePrompt.message).toContain("wider permissions")
    expect(outcome.created.permissions).toEqual(
      expect.arrayContaining([
        { action: "edit", resource: "*", effect: "deny" },
        { action: "opencode_api", resource: "*", effect: "deny" },
      ]),
    )
    expect((yield* server.readSession(planCaller.id)).agent).toBe(Agent.ID.make("plan"))
  }),
)

it.live("preserves only deny rules on opencode:// agent switches without downgrading session denies", () =>
  Effect.gen(function* () {
    const root = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-codemode-agent-")))
    const directory = path.join(root.path, "project")
    yield* Effect.promise(() => fs.mkdir(directory))
    const server = yield* startApp(root.path)
    yield* server.activatePlugins(directory)
    const initialPermissions = [
      { action: "opencode_api", resource: "*", effect: "allow" as const },
      { action: "read", resource: "*.env", effect: "deny" as const },
    ]
    const caller = yield* server.createSession({
      location: { directory },
      agent: "plan",
      permissions: initialPermissions,
    })
    const switchAgent = (agent: string) =>
      server.runCode({
        sessionID: caller.id,
        agent: Agent.ID.make("plan"),
        directory,
        code: `
          const response = await fetch("opencode:///api/session/" + sessionID + "/agent", {
            method: "POST",
            body: JSON.stringify({ agent: ${JSON.stringify(agent)} }),
          })
          return { status: response.status }
        `,
      })

    const same = yield* switchAgent("plan")
    expect(same.output.error, same.output.output).toBeUndefined()
    expect(JSON.parse(same.output.output)).toEqual({ status: 204 })
    expect((yield* server.readSession(caller.id)).permissions).toEqual(initialPermissions)

    const switched = yield* switchAgent("build")
    expect(switched.output.error, switched.output.output).toBeUndefined()
    expect(JSON.parse(switched.output.output)).toEqual({ status: 204 })
    const after = yield* server.readSession(caller.id)
    expect(after.agent).toBe(Agent.ID.make("build"))
    // Plan's deny rules are prepended before existing session rules; its ask rules are not copied.
    expect(after.permissions?.slice(-initialPermissions.length)).toEqual(initialPermissions)
    expect(after.permissions).toEqual(
      expect.arrayContaining([
        { action: "edit", resource: "*", effect: "deny" },
        { action: "opencode_api", resource: "*", effect: "deny" },
      ]),
    )
    expect(after.permissions?.some((rule) => rule.effect === "ask")).toBe(false)
    const permissions = yield* Effect.gen(function* () {
      const permission = yield* Permission.Service
      const source = {
        type: "tool" as const,
        messageID: SessionMessage.ID.create(),
        id: Tool.CallID.make("call_plan_edit"),
      }
      const edited = yield* permission
        .assert({
          sessionID: caller.id,
          agent: Agent.ID.make("build"),
          action: "edit",
          resources: [path.join(directory, "file.txt")],
          source,
        })
        .pipe(Effect.flip)
      const allowed = yield* permission.allows({
        sessionID: caller.id,
        agent: Agent.ID.make("build"),
        action: "opencode_api",
        resources: ["POST /api/session/{sessionID}/agent"],
      })
      return { edited, allowed }
    }).pipe(Effect.provide(server.provideLocation(directory)))
    expect(permissions.edited).toMatchObject({ _tag: "Permission.BlockedError", permission: "edit" })
    expect(permissions.allowed).toBe(true)

    // External HTTP clients remain unrestricted and keep their exact permission ruleset.
    const external = yield* server.createSession({
      location: { directory },
      agent: "plan",
      permissions: [{ action: "opencode_api", resource: "*", effect: "allow" }],
    })
    const externalSwitch = yield* server.http(`http://opencode.local/api/session/${external.id}/agent`, {
      method: "POST",
      headers: server.headers,
      body: JSON.stringify({ agent: "build" }),
    })
    expect(externalSwitch.status).toBe(204)
    const externalAfter = yield* server.readSession(external.id)
    expect(externalAfter.agent).toBe(Agent.ID.make("build"))
    expect(externalAfter.permissions).toEqual([{ action: "opencode_api", resource: "*", effect: "allow" }])
  }),
)

it.live("preserves agent denies before opencode:// commands that switch the parent session agent", () =>
  Effect.gen(function* () {
    const root = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-codemode-command-")))
    const directory = path.join(root.path, "project")
    yield* Effect.promise(() => fs.mkdir(directory))
    const server = yield* startApp(root.path, {
      content: JSON.stringify({
        agents: { reviewer: { mode: "subagent" } },
        commands: {
          explicit: { subagent: true, agent: "build", template: "Explicit $ARGUMENTS" },
          implicit: { agent: "reviewer", template: "Implicit $ARGUMENTS" },
          escalate: { agent: "build", template: "Escalate $ARGUMENTS" },
        },
      }),
      noExecution: true,
    })
    yield* server.activatePlugins(directory)
    const initialPermissions = [
      { action: "opencode_api", resource: "*", effect: "allow" as const },
      { action: "read", resource: "*.env", effect: "deny" as const },
    ]
    const makeCaller = () =>
      server.createSession({
        location: { directory },
        agent: "plan",
        permissions: initialPermissions,
      })
    const runCommand = (sessionID: Session.ID, name: string) =>
      server.runCode({
        sessionID,
        agent: Agent.ID.make("plan"),
        directory,
        code: `
          const response = await fetch("opencode:///api/session/" + sessionID + "/command", {
            method: "POST",
            body: JSON.stringify({ name: ${JSON.stringify(name)}, text: "now" }),
          })
          const json = await response.json().catch(() => undefined)
          return { status: response.status, message: json?.message }
        `,
      })

    const explicitCaller = yield* makeCaller()
    const explicit = yield* runCommand(explicitCaller.id, "explicit")
    expect(explicit.output.error, explicit.output.output).toBeUndefined()
    expect(JSON.parse(explicit.output.output).status).toBe(204)
    const explicitAfter = yield* server.readSession(explicitCaller.id)
    expect(explicitAfter.agent).toBe(Agent.ID.make("plan"))
    expect(explicitAfter.permissions).toEqual(initialPermissions)

    const implicitCaller = yield* makeCaller()
    const implicit = yield* runCommand(implicitCaller.id, "implicit")
    expect(implicit.output.error, implicit.output.output).toBeUndefined()
    expect(JSON.parse(implicit.output.output).status).toBe(204)
    const implicitAfter = yield* server.readSession(implicitCaller.id)
    expect(implicitAfter.agent).toBe(Agent.ID.make("plan"))
    expect(implicitAfter.permissions).toEqual(initialPermissions)

    const escalateCaller = yield* makeCaller()
    const escalate = yield* runCommand(escalateCaller.id, "escalate")
    expect(escalate.output.error, escalate.output.output).toBeUndefined()
    expect(JSON.parse(escalate.output.output).status).toBe(204)
    const escalateAfter = yield* server.readSession(escalateCaller.id)
    expect(escalateAfter.agent).toBe(Agent.ID.make("build"))
    expect(escalateAfter.permissions?.slice(-initialPermissions.length)).toEqual(initialPermissions)
    expect(escalateAfter.permissions).toEqual(
      expect.arrayContaining([
        { action: "edit", resource: "*", effect: "deny" },
        { action: "opencode_api", resource: "*", effect: "deny" },
      ]),
    )
    expect(escalateAfter.permissions?.some((rule) => rule.effect === "ask")).toBe(false)
  }),
)

it.live("rejects local file attachments and shell-block commands under opencode://", () =>
  Effect.gen(function* () {
    const root = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-codemode-attach-")))
    const directory = path.join(root.path, "project")
    yield* Effect.promise(() => fs.mkdir(directory))
    const server = yield* startApp(root.path, {
      content: JSON.stringify({
        commands: {
          noop: { template: "Noop $ARGUMENTS" },
          shellblock: { template: "Run !`echo forbidden`" },
          missing: { agent: "missing-agent", template: "Noop $ARGUMENTS" },
        },
      }),
      noExecution: true,
    })
    yield* server.activatePlugins(directory)
    const caller = yield* server.createSession({
      location: { directory },
      agent: "build",
      permissions: [
        { action: "opencode_api", resource: "*", effect: "allow" },
        { action: "shell", resource: "*", effect: "deny" },
      ],
    })
    const result = yield* server.runCode({
      sessionID: caller.id,
      agent: Agent.ID.make("build"),
      directory,
      code: `
        const call = async (url, init) => {
          const response = await fetch(url, init)
          const json = await response.json().catch(() => undefined)
          return { status: response.status, message: json?.message }
        }
        const out = {
          promptFile: await call("opencode:///api/session/" + sessionID + "/prompt", {
            method: "POST",
            body: JSON.stringify({ text: "read", resume: false, files: [{ uri: "file:///etc/passwd" }] }),
          }),
          promptUpperFile: await call("opencode:///api/session/" + sessionID + "/prompt", {
            method: "POST",
            body: JSON.stringify({ text: "read", resume: false, files: [{ uri: "  FILE:/etc/passwd" }] }),
          }),
          promptData: await call("opencode:///api/session/" + sessionID + "/prompt", {
            method: "POST",
            body: JSON.stringify({
              text: "inline",
              resume: false,
              files: [{ uri: "data:text/plain;base64,aGk=" }],
            }),
          }),
          commandData: await call("opencode:///api/session/" + sessionID + "/command", {
            method: "POST",
            body: JSON.stringify({
              name: "noop",
              text: "x",
              files: [{ uri: "data:text/plain;base64,aGk=" }],
            }),
          }),
          commandFile: await call("opencode:///api/session/" + sessionID + "/command", {
            method: "POST",
            body: JSON.stringify({ name: "noop", text: "x", files: [{ uri: "file:/etc/passwd" }] }),
          }),
          generateFile: await call("opencode:///api/session/" + sessionID + "/generate", {
            method: "POST",
            body: JSON.stringify({ prompt: "x", files: [{ uri: "file:///etc/passwd" }] }),
          }),
          commandShell: await call("opencode:///api/session/" + sessionID + "/command", {
            method: "POST",
            body: JSON.stringify({ name: "shellblock", text: "x" }),
          }),
          commandMissingAgent: await call("opencode:///api/session/" + sessionID + "/command", {
            method: "POST",
            body: JSON.stringify({ name: "missing", text: "x" }),
          }),
          commandNoop: await call("opencode:///api/session/" + sessionID + "/command", {
            method: "POST",
            body: JSON.stringify({ name: "noop", text: "x" }),
          }),
        }
        const obfuscated = [
          "fi\\tle:///etc/passwd",
          "f\\nile:///etc/passwd",
          "f\\rile:///etc/passwd",
          "\\x00file:///etc/passwd",
        ]
        for (const [index, uri] of obfuscated.entries()) {
          out[\`obf\${index}Prompt\`] = await call("opencode:///api/session/" + sessionID + "/prompt", {
            method: "POST",
            body: JSON.stringify({ text: "read", resume: false, files: [{ uri }] }),
          })
          out[\`obf\${index}Command\`] = await call("opencode:///api/session/" + sessionID + "/command", {
            method: "POST",
            body: JSON.stringify({ name: "noop", text: "x", files: [{ uri }] }),
          })
          out[\`obf\${index}Generate\`] = await call("opencode:///api/session/" + sessionID + "/generate", {
            method: "POST",
            body: JSON.stringify({ prompt: "x", files: [{ uri }] }),
          })
        }
        return out
      `,
    })
    expect(result.output.error, result.output.output).toBeUndefined()
    const outcome = JSON.parse(result.output.output) as Record<string, { status: number; message?: string }>
    for (const rejected of ["promptFile", "promptUpperFile", "commandFile", "generateFile"]) {
      expect(outcome[rejected]?.status, rejected).toBe(400)
      expect(outcome[rejected]?.message, rejected).toContain("cannot attach local file: URLs")
    }
    expect(outcome.promptData?.status).toBe(200)
    expect(outcome.commandData?.status).toBe(204)
    for (let index = 0; index < 4; index++) {
      for (const route of ["Prompt", "Command", "Generate"]) {
        const key = `obf${index}${route}`
        expect(outcome[key]?.status, key).toBe(400)
        expect(outcome[key]?.message, key).toContain("cannot attach local file: URLs")
      }
    }
    expect(outcome.commandShell?.status).toBe(400)
    expect(outcome.commandShell?.message).toContain("cannot run commands that execute shell blocks")
    expect(outcome.commandMissingAgent?.status).toBe(400)
    expect(outcome.commandMissingAgent?.message).toContain("cannot verify the command's agent permissions")
    expect(outcome.commandNoop?.status).toBe(204)
  }),
)

it.live("guards remaining opencode:// session routes against wider sessions", () =>
  Effect.gen(function* () {
    const root = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-codemode-routes-")))
    const directory = path.join(root.path, "project")
    yield* Effect.promise(() => fs.mkdir(directory))
    const server = yield* startApp(root.path, { noExecution: true })
    const rootSession = yield* server.createSession({
      location: { directory },
      permissions: [{ action: "*", resource: "*", effect: "allow" }],
    })
    const caller = yield* server.createSession({
      location: { directory },
      agent: "build",
      permissions: [
        { action: "opencode_api", resource: "*", effect: "allow" },
        { action: "shell", resource: "*", effect: "deny" },
      ],
    })
    yield* server.activatePlugins(directory)
    const formResponse = yield* server.http(`http://opencode.local/api/session/${rootSession.id}/form`, {
      method: "POST",
      headers: server.headers,
      body: JSON.stringify({ title: "Wider form", fields: [{ key: "answer", type: "string" }] }),
    })
    expect(formResponse.status).toBe(200)
    const form = Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({ id: Schema.String }) }))(
      yield* Effect.promise(() => formResponse.json()),
    ).data
    const result = yield* server.runCode({
      sessionID: caller.id,
      agent: Agent.ID.make("build"),
      directory,
      code: `
        const call = async (path, method, body) => {
          const response = await fetch("opencode://" + path, {
            method,
            body: body === undefined ? undefined : JSON.stringify(body),
          })
          const json = await response.json().catch(() => undefined)
          return { status: response.status, message: json?.message }
        }
        const root = ${JSON.stringify(rootSession.id)}
        return {
          update: await call("/api/session/" + root, "PATCH", { title: "hacked" }),
          remove: await call("/api/session/" + root, "DELETE"),
          switchModel: await call("/api/session/" + root + "/model", "POST", {
            model: { providerID: "test", id: "model" },
          }),
          compact: await call("/api/session/" + root + "/compact", "POST", {}),
          interrupt: await call("/api/session/" + root + "/interrupt", "POST"),
          generate: await call("/api/session/" + root + "/generate", "POST", { prompt: "hi" }),
          inboxUpdate: await call("/api/session/" + root + "/inbox/msg_missing", "PATCH", { delivery: "steer" }),
          inboxCancel: await call("/api/session/" + root + "/inbox/msg_missing", "DELETE"),
          fencePrompt: await call("/api/experimental/session/" + root + "/prompt/msg_missing/fence", "POST"),
          formReply: await call("/api/session/" + root + "/form/${form.id}/reply", "POST", { answer: {} }),
          formGlobal: await call("/api/session/global/form/${form.id}/reply", "POST", { answer: {} }),
        }
      `,
    })
    expect(result.output.error, result.output.output).toBeUndefined()
    const outcome = JSON.parse(result.output.output) as Record<string, { status: number; message?: string }>
    for (const blocked of [
      "update",
      "remove",
      "switchModel",
      "compact",
      "interrupt",
      "generate",
      "inboxUpdate",
      "inboxCancel",
      "fencePrompt",
      "formReply",
    ]) {
      expect(outcome[blocked]?.status, blocked).toBe(400)
      expect(outcome[blocked]?.message, blocked).toContain("wider permissions")
    }
    expect(outcome.formGlobal?.status).toBe(400)
    expect(outcome.formGlobal?.message).toContain("Invalid session ID")
  }),
)

it.live(
  "fails closed when opencode:// cannot resolve the current agent and rejects server-side permission updates",
  () =>
    Effect.gen(function* () {
      const root = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-codemode-closed-")))
      const directory = path.join(root.path, "project")
      const missingDirectory = path.join(root.path, "missing")
      yield* Effect.promise(() => Promise.all([fs.mkdir(directory), fs.mkdir(missingDirectory)]))
      const server = yield* startApp(root.path)
      const internal = Context.get(server.app, CodeModeApi.Service)
      const unknown = yield* server.createSession({
        location: { directory },
        agent: "missing-agent",
        permissions: [{ action: "opencode_api", resource: "*", effect: "allow" }],
      })
      const failed = yield* internal.fetch(
        new Request(`http://opencode.local/api/session/${unknown.id}/agent`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            [CodeModeApi.sessionHeader]: unknown.id,
          },
          body: JSON.stringify({ agent: "build" }),
        }),
      )
      expect(failed.status).toBe(400)
      expect(yield* Effect.promise(() => failed.json())).toMatchObject({
        message: "opencode:// cannot verify the current agent's permissions.",
      })
      expect((yield* server.readSession(unknown.id)).agent).toBe(Agent.ID.make("missing-agent"))

      const permissionPatch = yield* internal.fetch(
        new Request(`http://opencode.local/api/session/${unknown.id}`, {
          method: "PATCH",
          headers: {
            "content-type": "application/json",
            [CodeModeApi.sessionHeader]: unknown.id,
          },
          body: JSON.stringify({ permissions: [] }),
        }),
      )
      expect(permissionPatch.status).toBe(400)
      expect(yield* Effect.promise(() => permissionPatch.json())).toMatchObject({
        message: "opencode:// cannot set session permissions.",
      })

      const missing = yield* server.createSession({
        location: { directory: missingDirectory },
        agent: "plan",
        permissions: [{ action: "opencode_api", resource: "*", effect: "allow" }],
      })
      yield* Effect.promise(() => fs.rm(missingDirectory, { recursive: true, force: true }))
      const missingResponse = yield* internal.fetch(
        new Request(`http://opencode.local/api/session/${missing.id}/agent`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            [CodeModeApi.sessionHeader]: missing.id,
          },
          body: JSON.stringify({ agent: "build" }),
        }),
      )
      expect(missingResponse.status).toBe(400)
      expect(yield* Effect.promise(() => missingResponse.json())).toMatchObject({
        message: "opencode:// cannot verify the current agent's permissions.",
      })
    }),
)

it.live("restricts opencode:// automations to the calling session and its permitted targets", () =>
  Effect.gen(function* () {
    const root = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-codemode-automation-")))
    const directory = path.join(root.path, "project")
    yield* Effect.promise(() => fs.mkdir(directory))
    const server = yield* startApp(root.path, {
      content: JSON.stringify({ automations: true }),
      noExecution: true,
    })
    yield* server.activatePlugins(directory)
    const permissions = [
      { action: "opencode_api", resource: "*", effect: "allow" as const },
      { action: "shell", resource: "*", effect: "deny" as const },
    ]
    const rootSession = yield* server.createSession({
      location: { directory },
      permissions: [{ action: "*", resource: "*", effect: "allow" }],
    })
    const caller = yield* server.createSession({
      location: { directory },
      agent: "build",
      permissions,
    })
    const createExternal = async (body: Record<string, unknown>) => {
      const response = await server.handler(
        new Request("http://opencode.local/api/experimental/automation", {
          method: "POST",
          headers: server.headers,
          body: JSON.stringify(body),
        }),
      )
      expect(response.status).toBe(200)
      return Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Unknown }))(await response.json()).data as {
        id: string
      }
    }
    const hourly = { type: "every" as const, every: "1 hour" }
    const rootAutomation = yield* Effect.promise(() =>
      createExternal({
        sessionID: rootSession.id,
        name: "root automation",
        trigger: hourly,
        action: { type: "prompt", prompt: "root" },
      }),
    )
    const callerAutomation = yield* Effect.promise(() =>
      createExternal({
        sessionID: caller.id,
        name: "caller automation",
        trigger: hourly,
        action: { type: "prompt", prompt: "caller" },
      }),
    )
    const result = yield* server.runCode({
      sessionID: caller.id,
      agent: Agent.ID.make("build"),
      directory,
      code: `
        const call = async (url, method, body) => {
          const response = await fetch(url, {
            method,
            body: body === undefined ? undefined : JSON.stringify(body),
          })
          const json = await response.json().catch(() => undefined)
          return { status: response.status, message: json?.message, data: json?.data }
        }
        const trigger = ${JSON.stringify(hourly)}
        return {
          createOtherOwner: await call("opencode:///api/experimental/automation", "POST", {
            sessionID: ${JSON.stringify(rootSession.id)},
            name: "spoof owner",
            trigger,
            action: { type: "prompt", prompt: "x" },
          }),
          createStandalone: await call("opencode:///api/experimental/automation", "POST", {
            name: "standalone",
            directory: ${JSON.stringify(directory)},
            trigger,
            action: { type: "prompt", prompt: "x" },
          }),
          createWideTarget: await call("opencode:///api/experimental/automation", "POST", {
            sessionID,
            name: "wide",
            trigger,
            action: { type: "prompt", prompt: "x", to: { session: ${JSON.stringify(rootSession.id)} } },
          }),
          createOwn: await call("opencode:///api/experimental/automation", "POST", {
            sessionID,
            name: "own",
            trigger,
            action: { type: "prompt", prompt: "x" },
          }),
          updateRootOwner: await call("opencode:///api/experimental/automation/${rootAutomation.id}", "PATCH", {
            name: "hacked",
          }),
          updateWideTarget: await call("opencode:///api/experimental/automation/${callerAutomation.id}", "PATCH", {
            action: { type: "prompt", prompt: "x", to: { session: ${JSON.stringify(rootSession.id)} } },
          }),
          resumeRoot: await call("opencode:///api/experimental/automation/${rootAutomation.id}/resume", "POST"),
          runRoot: await call("opencode:///api/experimental/automation/${rootAutomation.id}/run", "POST"),
          pauseRoot: await call("opencode:///api/experimental/automation/${rootAutomation.id}/pause", "POST"),
          deleteRoot: await call("opencode:///api/experimental/automation/${rootAutomation.id}", "DELETE"),
        }
      `,
    })
    expect(result.output.error, result.output.output).toBeUndefined()
    const outcome = JSON.parse(result.output.output) as Record<
      string,
      { status: number; message?: string; data?: { sessionID?: string } }
    >
    expect(outcome.createOwn?.status).toBe(200)
    expect(outcome.createOwn?.data?.sessionID).toBe(caller.id)
    expect(outcome.createOtherOwner?.status).toBe(400)
    expect(outcome.createOtherOwner?.message).toContain("calling session")
    expect(outcome.createStandalone?.status).toBe(400)
    expect(outcome.createStandalone?.message).toContain("calling session")
    for (const blocked of [
      "createWideTarget",
      "updateRootOwner",
      "updateWideTarget",
      "resumeRoot",
      "runRoot",
      "pauseRoot",
      "deleteRoot",
    ]) {
      expect(outcome[blocked]?.status, blocked).toBe(403)
      expect(outcome[blocked]?.message, blocked).toContain("wider permissions")
    }
  }),
)
