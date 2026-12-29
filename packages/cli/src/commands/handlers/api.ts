import { EOL } from "node:os"
import type { Writable } from "node:stream"
import { Effect, Option, Schema } from "effect"
import { errorReported } from "effect/Runtime"
import { Commands } from "../commands"
import { Runtime } from "../../framework/runtime"
import { OpenCode } from "@opencode/client"
import { Service, type Endpoint } from "@opencode/client/effect/service"
import { waitForPluginActivation } from "../../services/plugin-startup"
import { ServerConnection } from "../../services/server-connection"

const methods = new Set(["delete", "get", "head", "options", "patch", "post", "put"])
// Other reads (including server-global and streaming endpoints) don't need the plugin inventory first.
const pluginReads = [
  /^\/api\/(?:agent|provider|integration)(?:\/[^/]+)?\/?$/,
  /^\/api\/(?:skill|command|model(?:\/default)?|plugin(?:\/gui)?|mcp(?:\/resource)?|websearch\/provider)\/?$/,
  /^\/api\/experimental\/skill\/discovery\/?$/,
  /^\/api\/experimental\/skill\/[^/]+\/file\/.*$/,
]

type Operation = {
  operationId?: string
}

type OpenApi = {
  paths?: Record<string, Record<string, Operation>>
}

export default Runtime.handler(
  Commands.commands.api,
  Effect.fn("cli.api")(function* (input) {
    const server = yield* ServerConnection.resolve({
      mismatch: "ignore",
    })
    const endpoint = server.endpoint
    const params = Option.getOrElse(input.param, () => ({}))
    const request = yield* resolveRequest(endpoint, input.request, params)
    const headers = new Headers(Service.headers(endpoint))
    for (const header of input.header) {
      const index = header.indexOf(":")
      if (index < 1) return yield* Effect.fail(new Error("Invalid header, expected name:value"))
      headers.set(header.slice(0, index).trim(), header.slice(index + 1).trim())
    }
    const body = Option.getOrUndefined(input.data)
    if (body !== undefined && !headers.has("content-type")) headers.set("content-type", "application/json")

    const url = new URL(request.path, endpoint.url)
    if (request.method === "GET" && pluginReads.some((route) => route.test(url.pathname))) {
      // Preserve the request's Location and auth, including the server's default when no directory is given.
      const client = OpenCode.make({ baseUrl: url.origin, headers })
      const activation = yield* waitForPluginActivation(
        client,
        url.searchParams.get("location[directory]") ?? undefined,
      )
      if (activation === "timed-out") {
        process.stderr.write(`Warning: Plugins were still loading; the result may be incomplete.${EOL}`)
      }
    }
    const response = yield* Effect.tryPromise(() =>
      fetch(url, {
        method: request.method,
        headers,
        body,
      }),
    )
    yield* Effect.tryPromise({
      try: () => writeBody(response.body, process.stdout, process.stdout.isTTY === true),
      catch: (cause) =>
        new IncompleteOutputError({
          method: request.method,
          path: request.path,
          reason: cause instanceof Error ? cause.message : String(cause),
        }),
    }).pipe(Effect.tapError((error) => Effect.sync(() => process.stderr.write(error.message + EOL))))
    if (!response.ok) {
      process.stderr.write(`HTTP ${response.status} ${response.statusText}${EOL}`)
      process.exitCode = 1
    }
  }),
)

/** The response body or stdout failed partway, so stdout holds only part of the response. Reported on one line. */
export class IncompleteOutputError extends Schema.TaggedError<IncompleteOutputError>()("Cli.IncompleteOutputError", {
  method: Schema.String,
  path: Schema.String,
  reason: Schema.String,
}) {
  override readonly [errorReported] = false

  override get message() {
    return `The output of ${this.method} ${this.path} is incomplete: ${this.reason}`
  }
}

// Write each chunk as it arrives so streaming responses such as `/api/event` show up before they end. A stream like that
// never ends on its own, so stop reading once the output closes (`| head -1`). A missing final newline is only added for a
// terminal, so output redirected to a file or pipe (e.g. a `/api/fs/read` download) is written byte for byte.
export async function writeBody(body: ReadableStream<Uint8Array> | null, output: Writable, newline = true) {
  if (!body) return
  const reader = body.getReader()
  const state = { failure: undefined as Error | undefined, pending: 0, closed: false, idle: () => {} }
  const stop = (error?: Error | null) => {
    if (error && !readerGone(error)) state.failure ??= error
    void reader.cancel().catch(() => {})
  }
  // Every write reports its own result, so a failure is seen even when it lands after the last chunk.
  const write = (chunk: Uint8Array | string) => {
    state.pending++
    return output.write(chunk, (error) => {
      if (error) stop(error)
      state.pending--
      if (state.pending === 0) state.idle()
    })
  }
  const onError = (error: Error) => stop(error)
  const onClose = () => {
    state.closed = true
    stop()
    state.idle()
  }
  output.on("error", onError).on("close", onClose)
  try {
    let last: number | undefined
    while (true) {
      const result = await reader.read()
      if (result.done) break
      if (result.value.length === 0) continue
      last = result.value[result.value.length - 1]
      if (!write(result.value) && !output.destroyed) await drained(output)
    }
    if (newline && !state.failure && last !== undefined && last !== 0x0a && output.writable) write(EOL)
  } finally {
    // Also when the body failed: a queued write can still fail (EPIPE), and its `error` event, which follows the
    // write's callback, must reach the listener rather than go unhandled.
    if (state.pending > 0 && !state.closed) await new Promise<void>((resolve) => (state.idle = resolve))
    await new Promise((resolve) => setImmediate(resolve))
    output.off("error", onError).off("close", onClose)
  }
  if (state.failure) throw state.failure
}

function readerGone(error: Error) {
  return "code" in error && (error.code === "EPIPE" || error.code === "ERR_STREAM_DESTROYED")
}

// Closing or failing the output also ends the wait: `stop` has cancelled the body by then.
function drained(output: Writable) {
  return new Promise<void>((resolve) => {
    const done = () => {
      output.off("drain", done).off("close", done).off("error", done)
      resolve()
    }
    output.once("drain", done).once("close", done).once("error", done)
  })
}

export function resolveOperation(spec: OpenApi, operationID: string, params: Record<string, string>) {
  for (const [path, operations] of Object.entries(spec.paths ?? {})) {
    for (const [method, operation] of Object.entries(operations)) {
      if (!methods.has(method) || operation.operationId !== operationID) continue
      return { method: method.toUpperCase(), path: interpolate(path, params) }
    }
  }
  throw new Error(`Operation not found: ${operationID}`)
}

export function rawRequest(input: readonly string[]) {
  if (input.length !== 2 || !methods.has(input[0].toLowerCase()) || !input[1].startsWith("/")) return
  return { method: input[0].toUpperCase(), path: input[1] }
}

function resolveRequest(endpoint: Endpoint, input: readonly string[], params: Record<string, string>) {
  const raw = rawRequest(input)
  if (raw) return Effect.succeed(raw)
  if (input.length !== 1) return Effect.fail(new Error("Expected an operation name or an HTTP method and path"))
  return Effect.tryPromise(async () => {
    const response = await fetch(new URL("/openapi.json", endpoint.url), { headers: Service.headers(endpoint) })
    if (!response.ok) throw new Error(`Failed to load OpenAPI document: HTTP ${response.status}`)
    return resolveOperation((await response.json()) as OpenApi, input[0], params)
  })
}

function interpolate(path: string, params: Record<string, string>) {
  const used = new Set<string>()
  const pathname = path.replaceAll(/\{([^}]+)\}/g, (_, name: string) => {
    const value = params[name]
    if (value === undefined) throw new Error(`Missing path parameter: ${name}`)
    used.add(name)
    return encodeURIComponent(value)
  })
  const query = new URLSearchParams(Object.entries(params).filter(([name]) => !used.has(name))).toString()
  return query ? `${pathname}?${query}` : pathname
}
