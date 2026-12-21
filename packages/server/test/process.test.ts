import { expect } from "bun:test"
import { Clock, Effect, Redacted } from "effect"
import { TestClock } from "effect/testing"
import { once } from "node:events"
import { createConnection } from "node:net"
import path from "node:path"
import { HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerProcess } from "../src/process"

it.live("authenticates API requests behind the frontend transform while allowing browser preflight", () =>
  Effect.gen(function* () {
    const fallback = "fallback".repeat(256)
    const server = yield* ServerProcess.start<never, never>(
      {
        hostname: "127.0.0.1",
        port: 0,
        password: "secret",
        cors: ["http://192.168.1.10:3001", "https://example.com"],
        app: { version: "test-version" },
        database: { path: ":memory:" },
      },
      undefined,
      (api) =>
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest
          const url = new URL(request.url, "http://localhost")
          if (url.pathname === "/api" || url.pathname.startsWith("/api/") || url.pathname === "/openapi.json")
            return yield* api
          return HttpServerResponse.raw(fallback, { contentType: "text/plain" })
        }),
    )
    const response = yield* Effect.promise(() =>
      fetch(new URL("/api/info", HttpServer.formatAddress(server.address)), {
        method: "OPTIONS",
        headers: {
          origin: "http://localhost:3000",
          "access-control-request-method": "GET",
          "access-control-request-headers": "authorization",
        },
      }),
    )

    expect(response.status).toBe(204)
    expect(response.headers.get("access-control-allow-origin")).toBe("http://localhost:3000")
    expect(response.headers.get("access-control-allow-headers")).toBe("authorization")

    const status = yield* Effect.promise(() =>
      fetch(new URL("/api/info", HttpServer.formatAddress(server.address)), {
        headers: {
          authorization: `Basic ${btoa("opencode:secret")}`,
          origin: "http://localhost:3000",
        },
      }),
    )

    expect(status.status).toBe(200)
    expect(status.headers.get("access-control-allow-origin")).toBe("http://localhost:3000")
    expect(yield* Effect.promise(() => status.json())).toMatchObject({ version: "test-version" })

    yield* Effect.forEach(
      ["http://192.168.1.10:3001", "https://example.com", "https://untrusted.example.com"],
      (origin) =>
        Effect.gen(function* () {
          const allowed = origin === "https://untrusted.example.com" ? null : origin
          const preflight = yield* Effect.promise(() =>
            fetch(new URL("/api/info", HttpServer.formatAddress(server.address)), {
              method: "OPTIONS",
              headers: {
                origin,
                "access-control-request-method": "GET",
                "access-control-request-headers": "authorization",
              },
            }),
          )
          expect(preflight.status).toBe(204)
          expect(preflight.headers.get("access-control-allow-origin")).toBe(allowed)

          const status = yield* Effect.promise(() =>
            fetch(new URL("/api/info", HttpServer.formatAddress(server.address)), {
              headers: { origin, authorization: `Basic ${btoa("opencode:secret")}` },
            }),
          )
          expect(status.status).toBe(200)
          expect(status.headers.get("access-control-allow-origin")).toBe(allowed)
          yield* Effect.promise(() => status.arrayBuffer())

          const denied = yield* Effect.promise(() =>
            fetch(new URL("/api/info", HttpServer.formatAddress(server.address)), { headers: { origin } }),
          )
          expect(denied.status).toBe(401)
          expect(denied.headers.get("access-control-allow-origin")).toBe(allowed)
          yield* Effect.promise(() => denied.arrayBuffer())
        }),
    )

    const event = yield* Effect.promise(() =>
      fetch(new URL("/api/event", HttpServer.formatAddress(server.address)), {
        headers: {
          "accept-encoding": "br",
          authorization: `Basic ${btoa("opencode:secret")}`,
        },
      }),
    )
    expect(event.status).toBe(200)
    expect(event.headers.get("content-encoding")).toBeNull()
    expect(event.headers.get("vary")?.toLowerCase()).toContain("accept-encoding")
    const body = event.body
    if (!body) return yield* Effect.die(new Error("Event response has no body"))
    const reader = body.getReader()
    yield* Effect.promise(() => readUntil(reader, "server.connected"))
    yield* server.updateAvailable("2.0.0")
    yield* Effect.promise(() => readUntil(reader, "installation.update-available"))
    yield* server.updated("2.0.0")
    yield* Effect.promise(() => readUntil(reader, "installation.updated"))
    yield* Effect.promise(() => reader.cancel())

    const eventGzip = yield* Effect.promise(() =>
      fetch(new URL("/api/event", HttpServer.formatAddress(server.address)), {
        headers: {
          "accept-encoding": "gzip",
          authorization: `Basic ${btoa("opencode:secret")}`,
        },
      }),
    )
    expect(eventGzip.status).toBe(200)
    expect(eventGzip.headers.get("content-encoding")).toBe("gzip")
    expect(eventGzip.headers.get("cache-control")?.toLowerCase()).toContain("no-transform")
    expect(eventGzip.headers.get("vary")?.toLowerCase()).toContain("accept-encoding")
    const gzipBody = eventGzip.body
    if (!gzipBody) return yield* Effect.die(new Error("Gzip event response has no body"))
    const gzipReader = gzipBody.getReader()
    yield* Effect.promise(() => readUntil(gzipReader, "server.connected"))
    yield* server.updateAvailable("2.0.1")
    yield* Effect.promise(() => readUntil(gzipReader, "installation.update-available"))
    yield* Effect.promise(() => gzipReader.cancel())

    yield* Effect.forEach(["gzip;q=0", "*"], (acceptEncoding) =>
      Effect.gen(function* () {
        const plainEvent = yield* Effect.promise(() =>
          fetch(new URL("/api/event", HttpServer.formatAddress(server.address)), {
            headers: {
              "accept-encoding": acceptEncoding,
              authorization: `Basic ${btoa("opencode:secret")}`,
            },
          }),
        )
        expect(plainEvent.status).toBe(200)
        expect(plainEvent.headers.get("content-encoding")).toBeNull()
        expect(plainEvent.headers.get("vary")?.toLowerCase()).toContain("accept-encoding")
        const plainBody = plainEvent.body
        if (!plainBody) return yield* Effect.die(new Error("Plain event response has no body"))
        const plainReader = plainBody.getReader()
        yield* Effect.promise(() => readUntil(plainReader, "server.connected"))
        yield* Effect.promise(() => plainReader.cancel())
      }),
    )

    const missing = yield* Effect.promise(() =>
      fetch(new URL("/missing", HttpServer.formatAddress(server.address)), {
        headers: {
          "accept-encoding": "br",
          authorization: `Basic ${btoa("opencode:secret")}`,
        },
      }),
    )
    expect(missing.status).toBe(200)
    expect(missing.headers.get("content-encoding")).toBe("br")
    expect(missing.headers.get("content-type")).toBe("text/plain")
    expect(missing.headers.get("vary")?.toLowerCase()).toContain("accept-encoding")
    expect(yield* Effect.promise(() => missing.text())).toBe(fallback)

    yield* Effect.forEach(["/api", "/api/missing", "/openapi.json"], (pathname) =>
      Effect.gen(function* () {
        const response = yield* Effect.promise(() => fetch(new URL(pathname, HttpServer.formatAddress(server.address))))
        expect(response.status).toBe(401)
        expect(yield* Effect.promise(() => response.json())).toEqual({
          _tag: "UnauthorizedError",
          message: "Authentication required",
        })
      }),
    )

    yield* Effect.forEach(["/", "/workspace/example", "/_assets/app.js", "/icons/icon.svg", "/sw.js"], (pathname) =>
      Effect.gen(function* () {
        yield* Effect.forEach(["GET", "HEAD"], (method) =>
          Effect.gen(function* () {
            yield* Effect.forEach([undefined, `Basic ${btoa("opencode:wrong")}`], (authorization) =>
              Effect.gen(function* () {
                const response = yield* Effect.promise(() =>
                  fetch(new URL(pathname, HttpServer.formatAddress(server.address)), {
                    method,
                    headers: authorization ? { authorization } : undefined,
                  }),
                )
                expect(response.status).toBe(200)
                expect(response.headers.get("www-authenticate")).toBeNull()
                expect(yield* Effect.promise(() => response.text())).toBe(method === "HEAD" ? "" : fallback)
              }),
            )
            const response = yield* Effect.promise(() =>
              fetch(new URL(pathname, HttpServer.formatAddress(server.address)), {
                method,
                headers: { authorization: `Basic ${btoa("opencode:secret")}` },
              }),
            )
            expect(response.status).toBe(200)
            expect(yield* Effect.promise(() => response.text())).toBe(method === "HEAD" ? "" : fallback)
          }),
        )
      }),
    )
  }),
)

it.live("pairing links redirect browsers to the app and redeem codes for tokens over JSON", () =>
  Effect.gen(function* () {
    const server = yield* ServerProcess.start<never, never>({
      hostname: "127.0.0.1",
      port: 0,
      password: "secret",
      app: { version: "test-version" },
      database: { path: ":memory:" },
      // Pairing reads managed policy, which loads config.
      models: { fetch: false },
    })
    const base = HttpServer.formatAddress(server.address)
    const request = (pathname: string, init?: RequestInit) =>
      Effect.promise(() => fetch(new URL(pathname, base), { redirect: "manual", ...init }))
    const pair = Effect.gen(function* () {
      const response = yield* request("/api/pair", {
        method: "POST",
        headers: { authorization: `Basic ${btoa("opencode:secret")}` },
      })
      expect(response.status).toBe(200)
      return (yield* Effect.promise(() => response.json())) as { code: string; expires_in: number }
    })

    const rejected = yield* request("/api/pair", { method: "POST" })
    expect(rejected.status).toBe(401)
    expect(rejected.headers.get("www-authenticate")).toBe('Basic realm="Secure Area"')
    // A Basic challenge on fetch makes browsers show a native prompt instead of the app's sign-in screen.
    const fetched = yield* request("/api/info", { headers: { "sec-fetch-mode": "cors" } })
    expect(fetched.status).toBe(401)
    expect(fetched.headers.get("www-authenticate")).toBeNull()

    const browser = yield* pair
    expect(browser.expires_in).toBe(300)
    // Browser HTML navigation redirects to the web app fragment without consuming the code or setting cookies.
    const redirect = yield* request(`/auth/connect/${browser.code}`, { headers: { accept: "text/html" } })
    expect(redirect.status).toBe(302)
    expect(redirect.headers.get("location")).toBe(`/#pair=${encodeURIComponent(browser.code)}`)
    expect(redirect.headers.get("cache-control")).toBe("no-store")
    expect(redirect.headers.get("set-cookie")).toBeNull()

    // The web app redeems the code explicitly via JSON and authenticates with HTTP Basic token credentials.
    const browserRedeemed = yield* request(`/auth/connect/${browser.code}`, {
      headers: { accept: "application/json" },
    })
    expect(browserRedeemed.status).toBe(200)
    const browserSession = (yield* Effect.promise(() => browserRedeemed.json())) as { token: string }
    expect(
      (
        yield* request("/api/info", {
          headers: { authorization: `Basic ${btoa(`opencode:${browserSession.token}`)}` },
        })
      ).status,
    ).toBe(200)
    // Legacy session cookies are never accepted.
    const legacyCookie = `opencode_session_${new URL(base).port}=${browserSession.token}`
    expect((yield* request("/api/info", { headers: { cookie: legacyCookie } })).status).toBe(401)
    expect((yield* request(`/auth/connect/${browser.code}`, { headers: { accept: "application/json" } })).status).toBe(
      401,
    )

    const client = yield* pair
    const redeemed = yield* request(`/auth/connect/${client.code}`)
    expect(redeemed.status).toBe(200)
    const session = (yield* Effect.promise(() => redeemed.json())) as { token: string }
    expect(
      (yield* request("/api/info", { headers: { authorization: `Basic ${btoa(`opencode:${session.token}`)}` } }))
        .status,
    ).toBe(200)
    expect((yield* request(`/auth/connect/${client.code}`)).status).toBe(401)
    expect((yield* request("/auth/connect/unknown")).status).toBe(401)
  }),
)

it.effect("RMM lease expiry interrupts an admitted prompt and disconnects SSE and WebSocket clients", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(1_800_000_000_000)
    const now = yield* Clock.currentTimeMillis
    const code = "test_0123456789-abcd"
    const modelStarted = Promise.withResolvers<AbortSignal>()
    const modelAborted = Promise.withResolvers<void>()
    const { path: directory } = yield* tmpdirScoped()
    const provider = "lease-fixture"
    const server = yield* ServerProcess.start<never, never>(
      {
        port: 0,
        password: "test-password",
        pairing: { code: Redacted.make(code), ttlSecs: 10 },
        rmmLeaseExpiresAt: now + 5_123,
        database: { path: ":memory:" },
        models: { fetch: false },
        config: {
          directory,
          project: false,
          content: JSON.stringify({
            providers: {
              [provider]: {
                package: "@opencode/ai/providers/openai-compatible",
                settings: { apiKey: "fixture", baseURL: "https://lease-fixture.invalid/v1" },
                models: { chat: {} },
              },
            },
          }),
        },
        fetch: (input, init) => {
          const request = new Request(input, init)
          if (new URL(request.url).hostname !== "lease-fixture.invalid") {
            return Promise.resolve(new Response(null, { status: 404 }))
          }
          modelStarted.resolve(request.signal)
          return new Promise((_, reject) => {
            request.signal.addEventListener(
              "abort",
              () => {
                modelAborted.resolve()
                reject(request.signal.reason)
              },
              { once: true },
            )
          })
        },
      },
      undefined,
      (api) =>
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest
          if (request.url !== "/lease-test-socket") return yield* api
          const socket = yield* request.upgrade
          const reader = yield* socket.reader
          yield* Effect.forever(reader.pull).pipe(Effect.ignore)
          return HttpServerResponse.empty()
        }),
    )
    const base = HttpServer.formatAddress(server.address)
    const basic = (secret: string) => ({ authorization: `Basic ${btoa(`opencode:${secret}`)}` })
    const request = (pathname: string, init?: RequestInit) =>
      Effect.promise((signal) => fetch(new URL(pathname, base), { ...init, signal }))
    const disabled = yield* request("/api/pair", { method: "POST", headers: basic("test-password") })
    expect(disabled.status).toBe(403)

    const path = `/auth/connect/${code}`
    expect((yield* request(path, { method: "HEAD" })).status).toBe(405)
    const redeemed = yield* request(path)
    expect(redeemed.status).toBe(200)
    const session = (yield* Effect.promise(() => redeemed.json())) as { token: string }
    expect((yield* request(path)).status).toBe(401)
    expect((yield* request("/api/info", { headers: basic(session.token) })).status).toBe(200)

    const events = yield* request("/api/event", { headers: basic(session.token) })
    expect(events.status).toBe(200)
    if (!events.body) return yield* Effect.die(new Error("Event response has no body"))
    const reader = events.body.getReader()
    yield* Effect.promise(() => readUntil(reader, "server.connected"))

    const wsUrl = new URL("/lease-test-socket", base)
    wsUrl.protocol = "ws:"
    const socket = yield* Effect.acquireRelease(
      Effect.sync(() => new WebSocket(wsUrl)),
      (ws) => Effect.sync(() => ws.close()),
    )
    const closed = once(socket, "close")
    yield* Effect.promise(() => once(socket, "open"))

    const catalog = "/api/model?location%5Bdirectory%5D=" + encodeURIComponent(directory)
    const headers = { ...basic(session.token), "content-type": "application/json" }
    yield* TestClock.withLive(
      Effect.gen(function* () {
        while (true) {
          const response = yield* request(catalog, { headers })
          const models: { data: { providerID: string }[] } = yield* Effect.promise(() => response.json())
          if (models.data.some((model) => model.providerID === provider)) return
          yield* Effect.sleep("10 millis")
        }
      }).pipe(Effect.timeout("8 seconds")),
    )
    const created = yield* request("/api/session", {
      method: "POST",
      headers,
      body: JSON.stringify({ location: { directory }, model: { providerID: provider, id: "chat" } }),
    })
    expect(created.status).toBe(200)
    const body: { data: { id: string } } = yield* Effect.promise(() => created.json())
    const admitted = yield* request(`/api/session/${body.data.id}/prompt`, {
      method: "POST",
      headers,
      body: JSON.stringify({ text: "Wait for the lease to expire." }),
    })
    expect(admitted.status).toBe(200)
    const signal = yield* TestClock.withLive(
      Effect.promise(() => modelStarted.promise).pipe(Effect.timeout("8 seconds")),
    )

    yield* TestClock.adjust(5_122)
    expect((yield* request("/api/info", { headers: basic(session.token) })).status).toBe(200)
    expect(signal.aborted).toBe(false)
    expect(socket.readyState).toBe(WebSocket.OPEN)
    yield* TestClock.adjust(1)
    yield* TestClock.withLive(Effect.promise(() => modelAborted.promise).pipe(Effect.timeout("3 seconds")))
    yield* Effect.promise(() => closed)
    expect(socket.readyState).toBe(WebSocket.CLOSED)
    yield* server.shutdown
    yield* Effect.promise(async () => {
      // A heartbeat can already be buffered when the socket closes.
      while (!(await reader.read().catch(() => ({ done: true }))).done) {}
    })
    expect((yield* request("/api/info", { headers: basic(session.token) })).status).toBe(401)
    expect((yield* request("/api/info", { headers: basic("test-password") })).status).toBe(401)
    expect(
      (yield* request("/api/info?auth_token=" + encodeURIComponent(btoa(`opencode:${session.token}`)))).status,
    ).toBe(401)
  }),
)

async function readUntil(reader: ReadableStreamDefaultReader<Uint8Array>, expected: string) {
  while (true) {
    const next = await reader.read()
    if (next.done) throw new Error(`Event stream ended before ${expected}`)
    if (new TextDecoder().decode(next.value).includes(expected)) return
  }
}

it.live("server info lists remote URLs alongside local addresses while they are available", () =>
  Effect.gen(function* () {
    const remote = { urls: ["https://example.opentunnel.xyz"] as ReadonlyArray<string> }
    const tmp = path.join((yield* tmpdirScoped()).path, "host-tmp")
    const info = (base: string) =>
      Effect.promise(() =>
        fetch(new URL("/api/info", base), { headers: { authorization: `Basic ${btoa("opencode:secret")}` } }).then(
          (response) => response.json() as Promise<{ urls: ReadonlyArray<string>; paths: { tmp: string } }>,
        ),
      )
    const server = yield* ServerProcess.start<never, never>(
      {
        hostname: "127.0.0.1",
        port: 0,
        password: "secret",
        database: { path: ":memory:" },
        fs: { tmp: path.relative(process.cwd(), tmp) },
      },
      {
        onListen: (address) =>
          Effect.gen(function* () {
            expect(yield* info(HttpServer.formatAddress(address))).toMatchObject({ paths: { tmp } })
            return Effect.void
          }),
      },
      undefined,
      () => remote.urls,
    )
    const base = HttpServer.formatAddress(server.address)
    expect(yield* info(base)).toMatchObject({ urls: [base, "https://example.opentunnel.xyz"], paths: { tmp } })
    remote.urls = []
    expect((yield* info(base)).urls).toEqual([base])
  }),
)

function rawHttpStatus(port: number, rawTarget: string, extraHeaders = "") {
  return new Promise<number>((resolve, reject) => {
    const socket = createConnection({ host: "127.0.0.1", port })
    let data = ""
    socket.on("connect", () => {
      socket.write(`GET ${rawTarget} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n${extraHeaders}Connection: close\r\n\r\n`)
    })
    socket.on("data", (chunk) => {
      data += chunk.toString("utf8")
    })
    socket.on("end", () => {
      const match = /^HTTP\/1\.1 (\d{3})/.exec(data)
      if (!match) return reject(new Error(`Unexpected HTTP response: ${JSON.stringify(data.slice(0, 200))}`))
      resolve(Number(match[1]))
    })
    socket.on("error", reject)
  })
}

it.live("rejects raw path-traversal ticket smuggling, //api cross-site bypass, and malformed //host URLs cleanly", () =>
  Effect.gen(function* () {
    const server = yield* ServerProcess.start<never, never>({
      hostname: "127.0.0.1",
      port: 0,
      password: "secret",
      database: { path: ":memory:" },
    })
    const port = Number(new URL(HttpServer.formatAddress(server.address)).port)
    const auth = `Authorization: Basic ${btoa("opencode:secret")}\r\n`

    expect(
      yield* Effect.promise(() =>
        rawHttpStatus(port, "/api/experimental/machine/file/read;path=gpu%3A%2Fetc%2Fpasswd&a=/../read?ticket=1"),
      ),
    ).toBe(401)
    expect(
      yield* Effect.promise(() =>
        rawHttpStatus(port, "/x/%2e%2e/api/experimental/machine/file/read?path=gpu%3A%2Fetc%2Fpasswd&ticket=1"),
      ),
    ).toBe(401)
    expect(yield* Effect.promise(() => rawHttpStatus(port, "//a:b/api/info"))).toBe(401)
    expect(yield* Effect.promise(() => rawHttpStatus(port, "//a:b/api/info", auth))).toBe(404)
    expect(
      yield* Effect.promise(() =>
        rawHttpStatus(port, "//api/info", `${auth}Sec-Fetch-Site: cross-site\r\nSec-Fetch-Mode: navigate\r\n`),
      ),
    ).toBe(403)
  }),
)

it.live("advertises a 60 s HTTP/1.1 Keep-Alive timeout", () =>
  Effect.gen(function* () {
    const server = yield* ServerProcess.start<never, never>({
      hostname: "127.0.0.1",
      port: 0,
      password: "secret",
      database: { path: ":memory:" },
    })
    const port = Number(new URL(HttpServer.formatAddress(server.address)).port)
    const auth = `Basic ${btoa("opencode:secret")}`
    const head = yield* Effect.promise(
      () =>
        new Promise<string>((resolve, reject) => {
          const socket = createConnection({ host: "127.0.0.1", port })
          let data = ""
          let settled = false
          const done = (fn: () => void) => {
            if (settled) return
            settled = true
            socket.destroy()
            fn()
          }
          socket.on("connect", () => {
            socket.write(`GET /api/info HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: ${auth}\r\n\r\n`)
          })
          socket.on("data", (chunk) => {
            data += chunk.toString("utf8")
            const end = data.indexOf("\r\n\r\n")
            if (end !== -1) done(() => resolve(data.slice(0, end)))
          })
          socket.on("end", () => done(() => reject(new Error(`Unexpected EOF: ${JSON.stringify(data.slice(0, 200))}`))))
          socket.on("error", (err) => done(() => reject(err)))
        }),
    )

    expect(head).toMatch(/^HTTP\/1\.1 200\b/)
    expect(head).toMatch(/\r\nconnection:\s*keep-alive\b/i)
    expect(head).toMatch(/\r\nkeep-alive:\s*timeout=60\b/i)
  }),
)

it.live("names the configured address when no interface has it", () =>
  Effect.gen(function* () {
    // TEST-NET-1 is reserved for documentation, so no interface carries it.
    const error = yield* ServerProcess.start<never, never>({
      hostname: "192.0.2.1",
      port: 0,
      password: "secret",
      app: { version: "test" },
      database: { path: ":memory:" },
    }).pipe(Effect.flip)

    expect(error).toBeInstanceOf(ServerProcess.AddressNotAvailableError)
    expect(error).toMatchObject({ hostname: "192.0.2.1", port: 0 })
    expect(error.message).toContain("Cannot listen on 192.0.2.1 port 0")
    expect(error.message).toContain("Tailscale")
  }),
)
