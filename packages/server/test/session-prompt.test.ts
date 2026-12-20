import { expect } from "bun:test"
import path from "node:path"
import { OpenCode } from "@opencode/client"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionRestart } from "@opencode/core/session/execution/restart"
import { Bus } from "@opencode/core/bus"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Context, Effect, Layer } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { tmpdir, tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"

const idle = (record: SessionExecution.Interface["wake"] = () => Effect.void) =>
  SessionExecution.node.replace(
    makeGlobalNode({
      service: SessionExecution.Service,
      layer: Layer.succeed(
        SessionExecution.Service,
        SessionExecution.Service.of({
          active: Effect.succeed(new Set()),
          isActive: () => Effect.succeed(false),
          resume: record,
          wake: record,
          poke: record,
          interrupt: () => Effect.succeed(false),
          awaitIdle: () => Effect.void,
        }),
      ),
      deps: [Bus.node],
    }),
  )

it.live("fences through both generated clients and preserves cancellation across a server restart", () =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped()
    const wakes: Session.ID[] = []
    const record = (id: Session.ID) => Effect.sync(() => void wakes.push(id))
    const boot = Effect.gen(function* () {
      const server = yield* ServerFetch.makeWithContext(
        {
          app: { version: "test" },
          database: { path: path.join(tmp.path, "fence.db") },
          config: { directory: tmp.path, project: false },
          fs: { filewatcher: false },
          models: { fetch: false },
        },
        { overrides: [idle(record)] },
      )
      const baseUrl = "http://opencode.local"
      const api = OpenCode.make({
        baseUrl,
        fetch: Object.assign(
          (input: string | URL | Request, init?: RequestInit) => server.handler(new Request(input, init)),
          {
            preconnect: fetch.preconnect,
          },
        ),
      })
      const request = (method: string, route: string, body?: unknown) =>
        Effect.promise(() =>
          server.handler(
            new Request(baseUrl + route, {
              method,
              headers: { "content-type": "application/json" },
              body: JSON.stringify(body),
            }),
          ),
        )
      return { ...server, api, request, baseUrl }
    })
    const ref = { sessionID: Session.ID.create(), inboxID: SessionMessage.ID.create() }
    const route = (sessionID: string, id: string) => `/api/experimental/session/${sessionID}/prompt/${id}/fence`
    const prompt = { id: ref.inboxID, text: "pending", resume: false }
    yield* Effect.gen(function* () {
      const server = yield* boot
      expect((yield* server.request("POST", route(ref.sessionID, ref.inboxID))).status).toBe(404)
      yield* Effect.promise(() => server.api.session.create({ id: ref.sessionID, location: { directory: tmp.path } }))
      expect((yield* server.request("DELETE", `/api/session/${ref.sessionID}/inbox/${ref.inboxID}`)).status).toBe(204)
      yield* Effect.promise(() => server.api.session.prompt({ sessionID: ref.sessionID, ...prompt }))
      const other = yield* Effect.promise(() => server.api.session.create({ location: { directory: tmp.path } }))
      expect((yield* server.request("POST", route(other.id, ref.inboxID))).status).toBe(409)
      const synthetic = yield* Effect.promise(() =>
        server.api.session.synthetic({ sessionID: other.id, text: "notice", resume: false }),
      )
      expect((yield* server.request("POST", route(other.id, synthetic.id))).status).toBe(409)
      expect(yield* Effect.promise(() => server.api.experimental.session.fencePrompt(ref))).toEqual({
        ...ref,
        outcome: "cancelled",
      })
      expect(yield* Effect.promise(() => server.api.session.inbox.list({ sessionID: ref.sessionID }))).toEqual([])
      const response = yield* server.request("POST", route(ref.sessionID, ref.inboxID))
      expect(response.status).toBe(200)
      expect(yield* Effect.promise(() => response.json())).toEqual({ data: { ...ref, outcome: "cancelled" } })
    }).pipe(Effect.scoped)

    const server = yield* boot
    yield* Context.get(server.context, SessionRestart.Service).resumeSuspendedSessions
    const effectClient = yield* Effect.promise(() => import("@opencode/client/effect"))
    const http = HttpClient.make((request) =>
      Effect.promise(() => server.handler(new Request(request.url, { method: request.method }))).pipe(
        Effect.map((response) => HttpClientResponse.fromWeb(request, response)),
      ),
    )
    const client = yield* effectClient.OpenCode.make({ baseUrl: server.baseUrl }).pipe(
      Effect.provideService(HttpClient.HttpClient, http),
    )
    expect(yield* client.experimental.session.fencePrompt(ref)).toEqual({ ...ref, outcome: "cancelled" })
    const absent = { ...ref, inboxID: SessionMessage.ID.create() }
    expect(yield* client.experimental.session.fencePrompt(absent)).toEqual({ ...absent, outcome: "fenced" })
    for (const id of [ref.inboxID, absent.inboxID]) {
      const response = yield* server.request("POST", `/api/session/${ref.sessionID}/prompt`, { id, text: "late retry" })
      expect(response.status).toBe(409)
      expect(yield* Effect.promise(() => response.json())).toMatchObject({ _tag: "ConflictError", resource: id })
    }
    expect(wakes).toEqual([])
  }),
)

it.live("rejects unknown prompt body keys instead of dropping them", () =>
  Effect.gen(function* () {
    const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-session-prompt-")))
    const handler = yield* ServerFetch.make(
      {
        app: { version: "test-version" },
        database: { path: ":memory:" },
        fs: { filewatcher: false },
        models: { fetch: false },
      },
      { overrides: [idle()] },
    )
    const request = (path: string, body: unknown) =>
      Effect.promise(async () => {
        const response = await handler(
          new Request(`http://opencode.local${path}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          }),
        )
        return { status: response.status, body: (await response.json()) as Record<string, unknown> }
      })
    const created = yield* request("/api/session", { location: { directory: tmp.path } })
    const sessionID = (created.body.data as { id: string }).id
    const prompt = (body: unknown) => request(`/api/session/${sessionID}/prompt`, body)

    expect(yield* prompt({ text: "ok", model: { providerID: "anthropic", modelID: "claude-sonnet-5" } })).toEqual({
      status: 400,
      body: {
        _tag: "InvalidRequestError",
        message:
          'Unknown key at ["model"]: prompts do not select a model; use session.switchModel or pass model when creating the session',
        kind: "Payload",
        field: "model",
      },
    })
    expect(yield* prompt({ text: "ok", agent: "build", extra: 1 })).toEqual({
      status: 400,
      body: {
        _tag: "InvalidRequestError",
        message: 'Unknown key at ["agent"]\nUnknown key at ["extra"]',
        kind: "Payload",
        field: "agent",
      },
    })
    expect(yield* prompt({ model: {} })).toMatchObject({
      status: 400,
      body: { _tag: "InvalidRequestError", message: expect.stringContaining('Missing key\n  at ["text"]') },
    })

    // shuvbro dispatches workers with this exact body, repeating the path's sessionID.
    expect(yield* prompt({ sessionID, text: "dispatch", delivery: "queue" })).toMatchObject({ status: 200 })
    expect(yield* prompt({ sessionID: "ses_other", text: "dispatch", delivery: "queue" })).toEqual({
      status: 400,
      body: {
        _tag: "InvalidRequestError",
        message: `Mismatched key at ["sessionID"]: body sessionID must match the path session ${sessionID}`,
        kind: "Payload",
        field: "sessionID",
      },
    })
    expect(
      yield* prompt({
        text: "@build hello",
        agents: [{ name: "build", mention: { start: 0, end: 6, text: "@build" }, stale: true }],
        metadata: { source: "test", nested: { anything: true } },
        delivery: "steer",
        resume: false,
      }),
    ).toMatchObject({ status: 200 })
  }),
)
