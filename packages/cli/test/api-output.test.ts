import { expect, test } from "bun:test"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import path from "node:path"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { OPENCODE_VERSION } from "../src/version"
import { isolatedEnv } from "./fixture/environment"

// Several times a pipe's capacity (64 KiB on Linux, up to 256 KiB elsewhere), so most of it is still queued when the
// command finishes.
const size = 4 * 1024 * 1024

test("api writes a response much larger than a pipe in full", async () => {
  await using root = await tmpdir()
  const body = JSON.stringify({ data: "x".repeat(size) })
  const server = createServer((request, response) => {
    if (request.url === "/api/info") {
      response.writeHead(200, { "content-type": "application/json" })
      response.end(JSON.stringify({ version: OPENCODE_VERSION, pid: process.pid, urls: [], paths: { tmp: root.path } }))
      return
    }
    if (request.url === "/api/large") {
      response.writeHead(200, { "content-type": "application/json" })
      response.end(body)
      return
    }
    // Promises more than it sends, then drops the connection.
    response.writeHead(200, { "content-type": "application/json", "content-length": String(body.length) })
    response.write(body.slice(0, 1024), () => response.socket?.destroy())
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  await using _server = { [Symbol.asyncDispose]: () => new Promise<void>((resolve) => server.close(() => resolve())) }
  const address = server.address() as AddressInfo
  const run = async (route: string) => {
    const child = Bun.spawn(
      [
        process.execPath,
        "run",
        path.join(import.meta.dir, "../src/index.ts"),
        "api",
        "GET",
        route,
        "--server",
        `http://127.0.0.1:${address.port}`,
      ],
      { cwd: root.path, env: isolatedEnv(root.path), stdin: "ignore", stdout: "pipe", stderr: "pipe" },
    )
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    return { stdout, stderr, code }
  }

  const [large, broken] = await Promise.all([run("/api/large"), run("/api/broken")])

  expect(large.stderr).toBe("")
  expect(large.code).toBe(0)
  expect(large.stdout.length).toBe(body.length + 1)
  expect(JSON.parse(large.stdout).data).toHaveLength(size)

  expect(broken.stderr).toContain("Failed to read the response to GET /api/broken; the output is incomplete")
  expect(broken.code).toBe(1)
})

const runtimes = [
  { name: "bun", command: process.execPath },
  { name: "node", command: Bun.which("node") },
].filter((runtime): runtime is { name: string; command: string } => runtime.command !== null)

test.each(runtimes)("flushAndExit waits for a slow reader under $name", async (runtime) => {
  await using root = await tmpdir()
  const script = path.join(root.path, "flush.mjs")
  await Bun.write(
    script,
    [
      `import { flushAndExit } from ${JSON.stringify(path.join(import.meta.dir, "../src/flush-exit.ts"))}`,
      `process.stdout.write("a".repeat(${size}))`,
      `process.stderr.write("queued\\n")`,
      "process.exitCode = 3",
      "flushAndExit(process.exitCode)",
    ].join("\n"),
  )
  const child = Bun.spawn([runtime.command, script], { stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  // Read nothing until the child has queued its output and started to exit; process.exit would drop the rest here.
  // Older Node releases print a type-stripping warning first.
  const stderr = child.stderr.getReader()
  const decoder = new TextDecoder()
  let text = ""
  while (!text.includes("queued\n")) {
    const result = await stderr.read()
    if (result.done) break
    text += decoder.decode(result.value, { stream: true })
  }
  expect(text).toContain("queued\n")
  const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited])
  expect(stdout.length).toBe(size)
  expect(code).toBe(3)
})
