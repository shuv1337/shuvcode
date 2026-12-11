import { appendFile, rename, rm, writeFile } from "node:fs/promises"

const [registration, mode, delay] = process.argv.slice(2)
if (registration === undefined || mode === undefined) throw new Error("Missing service fixture arguments")
const winnerProbed = registration + ".winner-probed"
if (mode === "failed") process.exit(1)
if (mode === "stderr-failed") {
  process.stderr.write("x".repeat(16_384) + "\nactionable startup failure\n")
  process.exit(1)
}
if (mode === "record-start") {
  await writeFile(registration + ".started", "")
  process.exit(1)
}
if (mode === "environment") {
  await writeFile(registration + ".environment", process.env.OPENCODE_SERVICE_ENV_TEST ?? "")
  await writeFile(registration + ".handoff", process.env.OPENCODE_PTY_HANDOFF ?? "null")
}
if (mode === "answer-before-register") await appendFile(registration + ".starts", process.pid + "\n")
if (mode === "scope-payload") {
  await appendFile(registration + ".starts", process.pid + "\n")
  if (delay === "fail") {
    process.stderr.write("Failed to start transient scope unit: synthetic payload failure\n")
    process.exit(23)
  }
}
if (mode === "signal") process.kill(process.pid, process.platform === "win32" ? "SIGTERM" : "SIGKILL")

let controlled = ""
if (mode === "controlled") {
  await appendFile(registration + ".starts", process.pid + "\n")
  const release = registration + `.release-${process.pid}`
  while (!(await Bun.file(release).exists())) await Bun.sleep(5)
  controlled = await Bun.file(release).text()
  if (controlled === "fail") {
    process.stderr.write("actionable startup failure: storage initialization denied\n")
    process.exit(23)
  }
}

if (mode === "delayed" || mode === "delayed-failed" || mode === "coordinated" || mode === "coordinated-failed-loser") {
  await appendFile(registration + ".starts", process.pid + "\n")
  const owner = await writeFile(registration + ".owner", String(process.pid), { flag: "wx" })
    .then(() => true)
    .catch(() => false)
  if (!owner) {
    if (mode === "coordinated") {
      // The real CLI waits for the incumbent to answer before exiting cleanly after a failed bind.
      const deadline = Date.now() + 10_000
      while (!(await Bun.file(winnerProbed).exists())) {
        if (Date.now() > deadline) {
          process.stderr.write("losing contender: the winner was never probed\n")
          process.exit(1)
        }
        await Bun.sleep(5)
      }
    }
    process.exit(mode === "coordinated-failed-loser" ? 1 : 0)
  }
  if (mode === "coordinated" || mode === "coordinated-failed-loser") {
    while ((await Bun.file(registration + ".starts").text()).trim().split("\n").length < 2) await Bun.sleep(10)
    if (mode === "coordinated-failed-loser") await Bun.sleep(Number(delay ?? 1_500))
    // A slow winner stays unregistered across several spawn delays, so only the contender cap prevents a third start.
    if (mode === "coordinated" && delay !== undefined) await Bun.sleep(Number(delay))
  } else await Bun.sleep(Number(delay))
  if (mode === "delayed-failed") process.exit(1)
}

let requests = 0
let version = "test"
if (mode === "old" || mode === "handoff" || mode === "slow-handoff") version = "old"
if (mode === "incompatible") version = "1.9.0"
if (mode === "compatible" || mode === "delayed-compatible") version = "2.1.0-next.1"
const id = crypto.randomUUID()
const handoff = {
  directory: registration + ".daemon",
  instanceID: crypto.randomUUID(),
  ticket: crypto.randomUUID(),
  expiresAt: Date.now() + 30_000,
}
const publish = Promise.withResolvers<void>()
const server = Bun.serve({
  hostname: mode === "answer-before-register" ? "127.0.0.1" : undefined,
  port: mode === "answer-before-register" ? Number(delay) : 0,
  async fetch(request): Promise<Response> {
    const pathname = new URL(request.url).pathname
    if (mode === "protocol" && pathname === "/api/experimental/persistent-pty/handoff") {
      await writeFile(registration + ".handoff-request", "")
      return Response.json({ handoff: null })
    }
    if (pathname === "/api/experimental/persistent-pty/handoff" && (mode === "handoff" || mode === "slow-handoff")) {
      if (request.method !== "POST" || request.headers.get("authorization") !== "Basic " + btoa("opencode:private"))
        return new Response(null, { status: 401 })
      // A handoff suspends running Code Mode scripts before answering, past the old 2-second request timeout.
      if (mode === "slow-handoff") await Bun.sleep(2_200)
      await writeFile(registration + ".prepared", JSON.stringify(handoff))
      return Response.json({ handoff })
    }
    if (pathname === "/api/experimental/persistent-pty/handoff" && mode === "handoff-broken")
      return new Response(null, { status: 500 })
    if (pathname !== "/api/info") return new Response(null, { status: 404 })
    if (mode === "protocol" && (await Bun.file(registration + ".missing-health").exists()))
      return new Response(null, { status: 404 })
    requests += 1
    if (mode === "answer-before-register" && requests === 3) publish.resolve()
    if (mode === "coordinated" && requests === 1) await writeFile(winnerProbed, "")
    if (mode === "starting") await writeFile(registration + ".status-request", "")
    if (mode === "hanging" || (mode === "slow" && requests <= 4) || controlled === "hang") {
      await appendFile(registration + ".requests", process.pid + "\n")
      return new Promise<Response>(() => {})
    }
    if (mode === "modern" && requests === 1) {
      await writeFile(registration + ".first-request", "")
      while (!(await Bun.file(registration + ".release").exists())) await Bun.sleep(5)
      return new Response(null, { status: 503 })
    }
    if (mode === "starting" && !(await Bun.file(registration + ".release").exists()))
      return Response.json(
        { version, pid: process.pid, urls: [server.url.toString()], paths: { tmp: "/tmp/opencode" } },
        { status: 503 },
      )
    if (mode === "failed-owner")
      return Response.json(
        { version, pid: process.pid, urls: [server.url.toString()], paths: { tmp: "/tmp/opencode" } },
        { status: 500 },
      )
    return Response.json({
      version,
      pid: process.pid,
      urls: [server.url.toString()],
      paths: { tmp: "/tmp/opencode" },
    })
  },
})

// Install handlers before publishing: a test may signal as soon as the registration appears.
if (controlled !== "hang") {
  process.on("SIGTERM", () => void shutdown("SIGTERM"))
  process.on("SIGINT", () => void shutdown("SIGINT"))
}

// Give ensure two complete health replies from the new PID while the old registration still exists.
if (mode === "answer-before-register") await publish.promise

await writeFile(
  registration + ".tmp",
  JSON.stringify({
    id,
    version,
    url: server.url.toString(),
    pid: process.pid,
    password: "private",
  }),
  { mode: 0o600 },
)
await rename(registration + ".tmp", registration)

async function shutdown(signal?: NodeJS.Signals) {
  if (signal !== undefined) await writeFile(registration + ".signal", signal)
  // A lingering server unregisters on SIGTERM but keeps running, and holds its port, until killed.
  if (mode === "lingering") {
    await rm(registration, { force: true })
    await writeFile(registration + ".unregistered", "")
    await Bun.sleep(Number(delay))
  }
  server.stop(true)
  process.exit()
}
