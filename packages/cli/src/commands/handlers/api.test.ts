import { describe, expect, test } from "bun:test"
import { once } from "node:events"
import { EOL } from "node:os"
import { PassThrough, Writable } from "node:stream"
import { rawRequest, resolveOperation, writeBody } from "./api"

describe("api request resolution", () => {
  test("resolves an operation ID with path and query parameters", () => {
    expect(
      resolveOperation(
        {
          paths: {
            "/api/session/{sessionID}": {
              get: { operationId: "session.get" },
            },
          },
        },
        "session.get",
        { sessionID: "ses/a", workspace: "work" },
      ),
    ).toEqual({ method: "GET", path: "/api/session/ses%2Fa?workspace=work" })
  })

  test("rejects a missing path parameter", () => {
    expect(() =>
      resolveOperation(
        { paths: { "/api/session/{sessionID}": { get: { operationId: "session.get" } } } },
        "session.get",
        {},
      ),
    ).toThrow("Missing path parameter: sessionID")
  })

  test("resolves curl-like method and path input", () => {
    expect(rawRequest(["post", "/api/foo"])).toEqual({ method: "POST", path: "/api/foo" })
    expect(rawRequest(["session.list"])).toBeUndefined()
  })
})

describe("api response output", () => {
  test("writes streamed chunks before the response ends", async () => {
    const output = new PassThrough()
    const written: string[] = []
    output.on("data", (chunk: Buffer) => written.push(chunk.toString()))
    let controller!: ReadableStreamDefaultController<Uint8Array>
    const done = writeBody(new ReadableStream<Uint8Array>({ start: (value) => void (controller = value) }), output)

    const first = once(output, "data")
    controller.enqueue(new TextEncoder().encode('data: {"type":"server.connected"}\n\n'))
    await first
    expect(written).toEqual(['data: {"type":"server.connected"}\n\n'])

    controller.close()
    await done
    expect(written).toEqual(['data: {"type":"server.connected"}\n\n'])
  })

  test("ends output with a newline", async () => {
    const output = new PassThrough()
    const written: string[] = []
    output.on("data", (chunk: Buffer) => written.push(chunk.toString()))
    await writeBody(new Response('{"ok":true}').body, output)
    expect(written.join("")).toBe('{"ok":true}' + EOL)
  })

  test("pauses the response while the output is full instead of buffering all of it", async () => {
    const output = new PassThrough({ highWaterMark: 4 })
    const chunk = new Uint8Array(1024).fill(0x61)
    let pulls = 0
    const body = new ReadableStream<Uint8Array>(
      {
        pull: (controller) => {
          pulls++
          if (pulls > 64) return controller.close()
          controller.enqueue(chunk)
        },
      },
      { highWaterMark: 0 },
    )
    const done = writeBody(body, output)
    // Let writeBody run as far as it can without a reader.
    for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve))
    expect(pulls).toBeLessThanOrEqual(2)

    const written: Buffer[] = []
    output.on("data", (value: Buffer) => written.push(value))
    await done
    expect(Buffer.concat(written).length).toBe(64 * 1024 + EOL.length)
  })

  test("rejects when the response body fails mid-stream so the command cannot exit cleanly", async () => {
    const output = new PassThrough()
    output.resume()
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        controller.enqueue(new TextEncoder().encode('{"partial":'))
        controller.error(new Error("socket closed"))
      },
    })
    await expect(writeBody(body, output)).rejects.toThrow("socket closed")
  })

  test("ends cleanly when the reader goes away (EPIPE) and stops reading", async () => {
    const cancelled = Promise.withResolvers<void>()
    const body = new ReadableStream<Uint8Array>({
      pull: (controller) => controller.enqueue(new Uint8Array(1024)),
      cancel: () => cancelled.resolve(),
    })
    await writeBody(body, failing("EPIPE", 4096))
    await cancelled.promise
  })

  test("rejects when stdout fails for any other reason, even on the last write", async () => {
    const chunks = (count: number) => {
      let sent = 0
      return new ReadableStream<Uint8Array>({
        pull: (controller) => (sent++ < count ? controller.enqueue(new Uint8Array(1024)) : controller.close()),
      })
    }
    await expect(writeBody(chunks(64), failing("ENOSPC", 4096))).rejects.toMatchObject({ code: "ENOSPC" })
    // Only the newline after the body fails, once the body has been read in full.
    await expect(writeBody(chunks(1), failing("ENOSPC", 1024))).rejects.toMatchObject({ code: "ENOSPC" })
  })

  test("keeps listening for a queued write's EPIPE after the body fails, and reports only the body", async () => {
    const release = Promise.withResolvers<(error: Error) => void>()
    const output = new Writable({ write: (_chunk, _encoding, callback) => release.resolve(callback) })
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => controller.enqueue(new Uint8Array(8)),
      pull: (controller) => controller.error(new Error("socket closed")),
    })
    let settled = false
    const done = writeBody(body, output).finally(() => {
      settled = true
    })
    const callback = await release.promise
    for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve))
    // Removing the listener now would leave the write's error event below unhandled.
    expect(settled).toBe(false)
    expect(output.listenerCount("error")).toBeGreaterThan(0)

    callback(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }))
    await expect(done).rejects.toThrow("socket closed")
  })

  test("writes binary output byte for byte", async () => {
    const output = new PassThrough()
    const written: Buffer[] = []
    output.on("data", (chunk: Buffer) => written.push(chunk))
    await writeBody(new Response(new Uint8Array([0x00, 0x01, 0xff])).body, output, false)
    expect([...Buffer.concat(written)]).toEqual([0x00, 0x01, 0xff])
  })

  test("writes text without a final newline unchanged when not adding one", async () => {
    const output = new PassThrough()
    const written: string[] = []
    output.on("data", (chunk: Buffer) => written.push(chunk.toString()))
    await writeBody(new Response("no final newline").body, output, false)
    expect(written.join("")).toBe("no final newline")
  })

  test("stops reading a stream that never ends once the output closes", async () => {
    const output = new PassThrough()
    const cancelled = Promise.withResolvers<void>()
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => controller.enqueue(new TextEncoder().encode("data: first\n\n")),
      cancel: () => cancelled.resolve(),
    })
    const first = once(output, "data")
    const done = writeBody(body, output)

    await first
    output.destroy()
    await done
    await cancelled.promise
  })
})

// Accepts `limit` bytes, then fails every write with `code`, the way a closed pipe or a full disk does.
function failing(code: string, limit: number) {
  let accepted = 0
  return new Writable({
    write(chunk: Buffer, _encoding, callback) {
      accepted += chunk.length
      if (accepted <= limit) return callback()
      callback(Object.assign(new Error(`write ${code}`), { code }))
    },
  })
}
