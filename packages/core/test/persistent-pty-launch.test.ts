import { describe, expect, test } from "bun:test"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { mkdir, rm, symlink, utimes, writeFile } from "node:fs/promises"
import path from "node:path"
import { binaryPath } from "@opencode/pty"
import { Effect, Fiber } from "effect"
import { makeDaemonTransport } from "../src/persistent-pty/daemon"
import { choose, detect, exitStatus, label, plist, resolveExecutable } from "../src/persistent-pty/launch"
import { it } from "./lib/effect"
import { listen, pong, temporaryDirectory, writeRegistration } from "./fixture/persistent-pty-daemon"
import { tmpdir } from "./fixture/tmpdir"

describe("choose", () => {
  test("starts the daemon directly outside macOS and inside the GUI session", () => {
    expect(choose({ platform: "linux", session: "Background", uid: 501, gui: true })).toEqual({ type: "direct" })
    expect(choose({ platform: "darwin", session: "Aqua", uid: 501, gui: true })).toEqual({ type: "direct" })
  })

  test("starts the daemon directly when the session cannot be read", () => {
    expect(choose({ platform: "darwin", session: undefined, uid: 501, gui: true })).toEqual({ type: "direct" })
    expect(choose({ platform: "darwin", session: "Background", uid: undefined, gui: true })).toEqual({
      type: "direct",
    })
  })

  test("moves an SSH-started server's daemon into the user's GUI domain", () => {
    expect(choose({ platform: "darwin", session: "Background", uid: 501, gui: true })).toEqual({
      type: "gui",
      domain: "gui/501",
      session: "Background",
    })
  })

  test("warns about the keychain when the user has no desktop login", () => {
    const launch = choose({ platform: "darwin", session: "Background", uid: 501, gui: false })
    expect(launch.type).toBe("direct")
    if (launch.type !== "direct") return
    expect(launch.warning).toContain("macOS Background session")
    expect(launch.warning).toContain("errSecInternalComponent")
  })
})

test("detect never runs launchctl off macOS", async () => {
  if (process.platform === "darwin") return
  expect(await detect()).toEqual({ type: "direct" })
})

test("plist runs the daemon once with escaped arguments and only the variables it reads", () => {
  const text = plist({
    label: label("abc"),
    program: ["/Users/a&b/opencode-pty", "daemon", "--name", "<id>"],
    environment: { PATH: "/usr/bin:/bin" },
  })
  expect(text).toContain("<key>Label</key><string>dev.shuvcode.opencode-pty.abc</string>")
  expect(text).toContain(
    "<key>ProgramArguments</key><array><string>/Users/a&amp;b/opencode-pty</string><string>daemon</string>" +
      "<string>--name</string><string>&lt;id&gt;</string></array>",
  )
  expect(text).toContain("<key>EnvironmentVariables</key><dict><key>PATH</key><string>/usr/bin:/bin</string></dict>")
  expect(text).toContain("<key>RunAtLoad</key><true/>")
  expect(text).toContain("<key>KeepAlive</key><false/>")
  expect(text).toContain("<key>AbandonProcessGroup</key><true/>")
})

test("exitStatus tells a running job from one whose process ended", () => {
  expect(exitStatus("\tstate = running\n\tlast exit code = (never exited)\n")).toBeUndefined()
  expect(exitStatus("\tstate = running\n\tlast exit code = 1\n")).toBeUndefined()
  expect(exitStatus("\tstate = spawn scheduled\n\tlast exit code = 78: EX_CONFIG\n")).toBe("78: EX_CONFIG")
  // Recorded from macOS 27.3 after SIGKILL: launchd reports the signal and no exit code.
  expect(exitStatus("\tstate = not running\n\tlast terminating signal = Killed: 9\n")).toBe("Killed: 9")
})

if (process.platform !== "win32")
  test("resolveExecutable finds a bare name on PATH and anchors a relative path", async () => {
    await using root = await tmpdir()
    const bin = path.join(root.path, "bin")
    await mkdir(bin)
    await writeFile(path.join(bin, "custom-pty"), "#!/bin/sh\n", { mode: 0o755 })
    expect(await resolveExecutable("custom-pty", `/nonexistent${path.delimiter}${bin}`)).toBe(
      path.join(bin, "custom-pty"),
    )
    expect(await resolveExecutable("bin/custom-pty", "")).toBe(path.resolve("bin/custom-pty"))
    await expect(resolveExecutable("custom-pty", "/nonexistent")).rejects.toThrow("Cannot find custom-pty on PATH")
  })

// A stand-in for launchctl that keeps loaded jobs in `state`, starts a job's program the way launchd does (without the
// caller's PATH), and logs every call. `bootstrap` waits while a `hold` file exists.
const fakeLaunchctl = (directory: string, refuse = false, failBootout = false) => `#!${process.execPath}
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { spawn } from "node:child_process"
const dir = ${JSON.stringify(directory)}
const args = process.argv.slice(2)
appendFileSync(dir + "/calls", JSON.stringify(args) + "\\n")
mkdirSync(dir + "/state", { recursive: true })
const loaded = (name) => dir + "/state/" + name
const alive = (pid) => { try { process.kill(pid, 0); return true } catch { return false } }
if (args[0] === "bootstrap") {
  while (existsSync(dir + "/hold")) await Bun.sleep(10)
  if (${refuse}) { process.stderr.write("Bootstrap failed: 5: Input/output error\\n"); process.exit(5) }
  const text = readFileSync(args[2], "utf8")
  const name = text.match(/<key>Label<\\/key><string>(.*?)<\\/string>/)[1]
  if (existsSync(loaded(name))) { process.stderr.write("Bootstrap failed: 5: Input/output error\\n"); process.exit(5) }
  writeFileSync(dir + "/plist", text)
  const program = [...text.match(/<key>ProgramArguments<\\/key><array>(.*?)<\\/array>/)[1].matchAll(/<string>(.*?)<\\/string>/g)].map((match) => match[1])
  const child = spawn(program[0], program.slice(1), { detached: true, stdio: "ignore", env: { PATH: "/usr/bin:/bin" } })
  child.on("error", () => {})
  child.unref()
  writeFileSync(loaded(name), String(child.pid ?? 0))
}
if (args[0] === "bootout" && ${failBootout} && existsSync(dir + "/fail-bootout")) {
  process.stderr.write("Boot-out failed: 1: Operation not permitted\\n")
  process.exit(1)
}
if (args[0] === "bootout" || args[0] === "print") {
  const name = args[1].split("/").at(-1)
  if (!existsSync(loaded(name)) && args[0] === "print") { process.stderr.write("Could not find service\\n"); process.exit(113) }
  if (!existsSync(loaded(name))) { process.stderr.write("Boot-out failed: 3: No such process\\n"); process.exit(3) }
  const pid = Number(readFileSync(loaded(name), "utf8"))
  if (args[0] === "print") console.log("last exit code = " + (pid && alive(pid) ? "(never exited)" : "1"))
  else { if (pid && alive(pid)) process.kill(pid, "SIGTERM"); rmSync(loaded(name)) }
}
`

const gui = () => Promise.resolve({ type: "gui" as const, domain: "gui/501", session: "Background" })

const setup = (refuse = false, failBootout = false) =>
  Effect.gen(function* () {
    const root = yield* temporaryDirectory()
    const launchctl = path.join(root, "launchctl")
    yield* Effect.promise(() => writeFile(launchctl, fakeLaunchctl(root, refuse, failBootout), { mode: 0o755 }))
    const calls = () =>
      Effect.promise(() =>
        Bun.file(path.join(root, "calls"))
          .text()
          .then(
            (text) =>
              text
                .trim()
                .split("\n")
                .map((line) => JSON.parse(line) as string[]),
            () => [] as string[][],
          ),
      )
    return { root, runtime: path.join(root, "runtime"), launchctl, calls }
  })

const real = process.platform !== "win32" && binaryPath !== undefined && existsSync(binaryPath) ? it.live : it.live.skip
const pty = binaryPath ?? ""
const posix = process.platform !== "win32" ? it.live : it.live.skip

real("starts the daemon as a GUI-domain launchd job and removes the job once it stops", () =>
  Effect.gen(function* () {
    const fixture = yield* setup()
    const daemon = yield* makeDaemonTransport(fixture.runtime, "gui-daemon", () => Promise.resolve(pty), undefined, {
      detect: gui,
      launchctl: fixture.launchctl,
    })
    expect(yield* daemon.request({ op: "list", mode: "pipe" }, true)).toEqual({ type: "processes", processes: [] })

    const job = `gui/501/${label("gui-daemon")}`
    expect(yield* fixture.calls()).toEqual([
      ["bootout", job],
      ["bootstrap", "gui/501", path.join(fixture.runtime, "gui-daemon.plist")],
    ])
    // launchd has the definition; only the job record stays.
    expect(readdirSync(fixture.runtime)).not.toContain("gui-daemon.plist")
    expect(readdirSync(fixture.runtime)).toContain("gui-daemon.job")
    const definition = yield* Effect.promise(() => Bun.file(path.join(fixture.root, "plist")).text())
    expect(definition).toContain(
      `<string>${pty}</string><string>daemon</string><string>--runtime-dir</string><string>${fixture.runtime}</string>` +
        "<string>--name</string><string>gui-daemon</string>",
    )

    expect(yield* daemon.shutdown).toEqual({ type: "ok" })
    expect((yield* fixture.calls()).at(-1)).toEqual(["bootout", job])
    expect(readdirSync(fixture.runtime)).not.toContain("gui-daemon.job")
  }),
)

real("writes an absolute program path when the binary is found on the server's PATH", () =>
  Effect.gen(function* () {
    const fixture = yield* setup()
    const bin = path.join(fixture.root, "bin")
    yield* Effect.promise(async () => {
      await mkdir(bin)
      await symlink(pty, path.join(bin, "custom-opencode-pty"))
    })
    const previous = process.env.PATH
    process.env.PATH = `${bin}${path.delimiter}${previous ?? ""}`
    yield* Effect.addFinalizer(() => Effect.sync(() => (process.env.PATH = previous)))

    const daemon = yield* makeDaemonTransport(
      fixture.runtime,
      "path-daemon",
      () => Promise.resolve("custom-opencode-pty"),
      undefined,
      { detect: gui, launchctl: fixture.launchctl },
    )
    expect(yield* daemon.request({ op: "list", mode: "pipe" }, true)).toEqual({ type: "processes", processes: [] })
    const definition = yield* Effect.promise(() => Bun.file(path.join(fixture.root, "plist")).text())
    expect(definition).toContain(`<string>${path.join(bin, "custom-opencode-pty")}</string><string>daemon</string>`)
    yield* daemon.shutdown
  }),
)

real("removes the job of a daemon that died before shutdown, even from a successor outside the GUI", () =>
  Effect.gen(function* () {
    const fixture = yield* setup()
    const first = yield* makeDaemonTransport(fixture.runtime, "crashed", () => Promise.resolve(pty), undefined, {
      detect: gui,
      launchctl: fixture.launchctl,
    })
    yield* first.request({ op: "list", mode: "pipe" }, true)
    const pid = Number(readFileSync(path.join(fixture.root, "state", label("crashed")), "utf8"))
    process.kill(pid, "SIGKILL")
    yield* waitUntil(() => isAlive(pid).pipe(Effect.map((alive) => !alive)))

    // The successor knows the daemon's name from the restart handoff but runs in the GUI session itself.
    const successor = yield* makeDaemonTransport(fixture.runtime, "crashed", () => Promise.resolve(pty), undefined, {
      detect: () => Promise.resolve({ type: "direct" }),
      launchctl: fixture.launchctl,
    })
    expect(yield* successor.shutdown).toBeUndefined()
    expect((yield* fixture.calls()).at(-1)).toEqual(["bootout", `gui/501/${label("crashed")}`])
    expect(readdirSync(fixture.runtime)).not.toContain("crashed.job")
  }),
)

real("boots out the old job before starting the daemon again in the same process", () =>
  Effect.gen(function* () {
    const fixture = yield* setup()
    const daemon = yield* makeDaemonTransport(fixture.runtime, "again", () => Promise.resolve(pty), undefined, {
      detect: gui,
      launchctl: fixture.launchctl,
    })
    yield* daemon.request({ op: "list", mode: "pipe" }, true)
    const pid = Number(readFileSync(path.join(fixture.root, "state", label("again")), "utf8"))
    process.kill(pid, "SIGKILL")
    yield* waitUntil(() => isAlive(pid).pipe(Effect.map((alive) => !alive)))

    expect(yield* daemon.request({ op: "list", mode: "pipe" }, true)).toEqual({ type: "processes", processes: [] })
    const job = `gui/501/${label("again")}`
    const calls = (yield* fixture.calls()).filter((call) => call[0] !== "print")
    expect(calls.slice(-2)).toEqual([
      ["bootout", job],
      ["bootstrap", "gui/501", path.join(fixture.runtime, "again.plist")],
    ])
    yield* daemon.shutdown
  }),
)

real("sweeps the job of a daemon left behind by a crashed server", () =>
  Effect.gen(function* () {
    const fixture = yield* setup()
    const crashed = yield* makeDaemonTransport(fixture.runtime, "orphan", () => Promise.resolve(pty), undefined, {
      detect: gui,
      launchctl: fixture.launchctl,
    })
    yield* crashed.request({ op: "list", mode: "pipe" }, true)
    const pid = Number(readFileSync(path.join(fixture.root, "state", label("orphan")), "utf8"))
    process.kill(pid, "SIGKILL")
    yield* waitUntil(() => isAlive(pid).pipe(Effect.map((alive) => !alive)))

    // A fresh server picks a new name and cannot know the old one.
    const next = yield* makeDaemonTransport(fixture.runtime, "next", () => Promise.resolve(pty), undefined, {
      detect: gui,
      launchctl: fixture.launchctl,
    })
    yield* next.request({ op: "list", mode: "pipe" }, true)
    expect(yield* fixture.calls()).toContainEqual(["bootout", `gui/501/${label("orphan")}`])
    expect(readdirSync(fixture.runtime)).not.toContain("orphan.job")
    yield* next.shutdown
  }),
)

real("leaves another server's job alone while launchd is still loading it", () =>
  Effect.gen(function* () {
    const fixture = yield* setup()
    const hold = path.join(fixture.root, "hold")
    yield* Effect.promise(() => writeFile(hold, ""))
    const first = yield* makeDaemonTransport(fixture.runtime, "first", () => Promise.resolve(pty), undefined, {
      detect: gui,
      launchctl: fixture.launchctl,
    })
    const starting = yield* first
      .request({ op: "list", mode: "pipe" }, true)
      .pipe(Effect.forkChild({ startImmediately: true }))
    const calls = path.join(fixture.root, "calls")
    yield* waitUntil(() => existsSync(calls) && readFileSync(calls, "utf8").includes('"bootstrap"'))

    // Its record exists, but neither its job nor its daemon is there yet.
    const second = yield* makeDaemonTransport(fixture.runtime, "second", () => Promise.resolve(pty), undefined, {
      detect: () => Promise.resolve({ type: "direct" }),
      launchctl: fixture.launchctl,
    })
    yield* second.request({ op: "list", mode: "pipe" }, true)
    expect(readdirSync(fixture.runtime)).toContain("first.job")

    yield* Effect.promise(() => rm(hold))
    expect(yield* Fiber.join(starting)).toEqual({ type: "processes", processes: [] })
    const job = `gui/501/${label("first")}`
    expect((yield* fixture.calls()).filter((call) => call[0] === "bootout" && call[1] === job)).toHaveLength(1)
    expect(readdirSync(fixture.runtime)).toContain("first.job")
    yield* second.shutdown
    yield* first.shutdown
  }),
)

real("drops a record whose job never loaded only once it is long stale", () =>
  Effect.gen(function* () {
    const fixture = yield* setup()
    yield* Effect.promise(async () => {
      await mkdir(fixture.runtime, { recursive: true })
      const job = JSON.stringify({ domain: "gui/501", label: label("never") })
      await writeFile(path.join(fixture.runtime, "never.job"), job)
      await writeFile(path.join(fixture.runtime, "ancient.job"), job.replace("never", "ancient"))
      const old = new Date(Date.now() - 60 * 60_000)
      await utimes(path.join(fixture.runtime, "ancient.job"), old, old)
    })
    const daemon = yield* makeDaemonTransport(fixture.runtime, "sweeper", () => Promise.resolve(pty), undefined, {
      detect: () => Promise.resolve({ type: "direct" }),
      launchctl: fixture.launchctl,
    })
    yield* daemon.request({ op: "list", mode: "pipe" }, true)
    const entries = readdirSync(fixture.runtime)
    expect(entries).toContain("never.job")
    expect(entries).not.toContain("ancient.job")
    expect((yield* fixture.calls()).filter((call) => call[0] === "bootout")).toEqual([])
    yield* daemon.shutdown
  }),
)

posix("removes the job when the shutdown request gets no reply, and still reports the request", () =>
  Effect.gen(function* () {
    const fixture = yield* setup()
    const directory = path.join(fixture.runtime, "silent")
    const socketPath = path.join(directory, "daemon.sock")
    yield* Effect.promise(() => mkdir(directory, { recursive: true }))
    yield* listen(socketPath, (socket, request) => {
      if (request.op === "ping") return pong
      if (request.op === "shutdown") return void socket.destroy()
      return { type: "processes", processes: [] }
    })
    yield* Effect.promise(async () => {
      await writeRegistration(directory, socketPath)
      await writeFile(
        path.join(fixture.runtime, "silent.job"),
        JSON.stringify({ domain: "gui/501", label: label("silent") }),
      )
    })
    const daemon = yield* makeDaemonTransport(fixture.runtime, "silent", undefined, undefined, {
      detect: gui,
      launchctl: fixture.launchctl,
    })
    yield* daemon.request({ op: "list", mode: "pipe" })

    const error = yield* daemon.shutdown.pipe(Effect.flip)
    expect(error.kind).toBe("response")
    expect(yield* fixture.calls()).toEqual([["bootout", `gui/501/${label("silent")}`]])
    expect(readdirSync(fixture.runtime)).not.toContain("silent.job")
  }),
)

posix("keeps a job record it cannot read and reports it", () =>
  Effect.gen(function* () {
    const fixture = yield* setup()
    // A directory where the record should be fails to read with EISDIR rather than ENOENT.
    yield* Effect.promise(() => mkdir(path.join(fixture.runtime, "unreadable.job"), { recursive: true }))
    const daemon = yield* makeDaemonTransport(fixture.runtime, "unreadable", undefined, undefined, {
      detect: gui,
      launchctl: fixture.launchctl,
    })
    const error = yield* daemon.shutdown.pipe(Effect.flip)
    expect(error.kind).toBe("launchd")
    expect(readdirSync(fixture.runtime)).toContain("unreadable.job")
    expect(yield* fixture.calls()).toEqual([])
  }),
)

real("removes the job when interrupted while launchd is still loading it", () =>
  Effect.gen(function* () {
    const fixture = yield* setup()
    yield* Effect.promise(() => writeFile(path.join(fixture.root, "hold"), ""))
    const daemon = yield* makeDaemonTransport(fixture.runtime, "held", () => Promise.resolve(pty), undefined, {
      detect: gui,
      launchctl: fixture.launchctl,
    })
    const request = yield* daemon
      .request({ op: "list", mode: "pipe" }, true)
      .pipe(Effect.forkChild({ startImmediately: true }))
    const calls = path.join(fixture.root, "calls")
    yield* waitUntil(() => existsSync(calls) && readFileSync(calls, "utf8").includes('"bootstrap"'))
    const interrupted = yield* Fiber.interrupt(request).pipe(Effect.forkChild({ startImmediately: true }))
    yield* Effect.promise(() => rm(path.join(fixture.root, "hold")))
    yield* Fiber.join(interrupted)

    const job = `gui/501/${label("held")}`
    expect((yield* fixture.calls()).filter((call) => call[0] !== "print")).toEqual([
      ["bootout", job],
      ["bootstrap", "gui/501", path.join(fixture.runtime, "held.plist")],
      ["bootout", job],
    ])
    expect(existsSync(path.join(fixture.root, "state", label("held")))).toBe(false)
  }),
)

real("fails shutdown when launchd will not remove the job, and keeps the record for a retry", () =>
  Effect.gen(function* () {
    const fixture = yield* setup(false, true)
    const daemon = yield* makeDaemonTransport(fixture.runtime, "stuck", () => Promise.resolve(pty), undefined, {
      detect: gui,
      launchctl: fixture.launchctl,
    })
    yield* daemon.request({ op: "list", mode: "pipe" }, true)
    yield* Effect.promise(() => writeFile(path.join(fixture.root, "fail-bootout"), ""))
    const error = yield* daemon.shutdown.pipe(Effect.flip)
    expect(error.kind).toBe("launchd")
    expect(error.message).toContain("Operation not permitted")
    expect(readdirSync(fixture.runtime)).toContain("stuck.job")

    yield* Effect.promise(() => rm(path.join(fixture.root, "fail-bootout")))
    expect(yield* daemon.shutdown).toBeUndefined()
    expect(readdirSync(fixture.runtime)).not.toContain("stuck.job")
  }),
)

real("starts the daemon in the server's own session when launchd refuses the job", () =>
  Effect.gen(function* () {
    const fixture = yield* setup(true)
    const daemon = yield* makeDaemonTransport(fixture.runtime, "refused", () => Promise.resolve(pty), undefined, {
      detect: gui,
      launchctl: fixture.launchctl,
    })
    expect(yield* daemon.request({ op: "list", mode: "pipe" }, true)).toEqual({ type: "processes", processes: [] })
    expect(readdirSync(fixture.runtime)).not.toContain("refused.job")
    expect(yield* daemon.shutdown).toEqual({ type: "ok" })
    expect((yield* fixture.calls()).map((call) => call[0])).toEqual(["bootout", "bootstrap"])
  }),
)

if (process.platform !== "win32")
  it.live("gives up quickly and boots the job out when the daemon exits during startup", () =>
    Effect.gen(function* () {
      const fixture = yield* setup()
      const broken = path.join(fixture.root, "broken-opencode-pty")
      yield* Effect.promise(() => writeFile(broken, "#!/bin/sh\nexit 78\n", { mode: 0o755 }))
      const daemon = yield* makeDaemonTransport(fixture.runtime, "broken", () => Promise.resolve(broken), undefined, {
        detect: gui,
        launchctl: fixture.launchctl,
      })
      const started = Date.now()
      const error = yield* daemon.request({ op: "list", mode: "pipe" }, true).pipe(Effect.flip)
      // Every attempt sees the exit at a peek instead of waiting out its 5 s deadline, which took 20 s for the four.
      expect(Date.now() - started).toBeLessThan(15_000)
      expect(error.message).toContain("opencode-pty exited during startup (1)")
      const calls = (yield* fixture.calls()).filter((call) => call[0] !== "print")
      const bootstraps = calls.filter((call) => call[0] === "bootstrap").length
      expect(bootstraps).toBeGreaterThan(0)
      // One bootout clears the label before each bootstrap, and one removes the failed job after it.
      expect(calls.filter((call) => call[0] === "bootout")).toHaveLength(bootstraps * 2)
      expect(calls.at(-1)?.[0]).toBe("bootout")
      expect(readdirSync(fixture.runtime).filter((entry) => entry.endsWith(".job"))).toEqual([])
    }),
  )

if (process.platform !== "win32")
  it.live("boots the job out when its daemon speaks another protocol", () =>
    Effect.gen(function* () {
      const fixture = yield* setup()
      const old = path.join(fixture.root, "old-opencode-pty")
      // Registers like an older release would, then idles.
      yield* Effect.promise(() =>
        writeFile(
          old,
          [
            "#!/bin/sh",
            'mkdir -p "$3/$5"',
            `printf '{"instance_id":"old","pid":%s,"protocol":7,"socket":"none","token":"t","features":[]}' $$ > "$3/$5/service.json"`,
            "exec sleep 30",
          ].join("\n"),
          { mode: 0o755 },
        ),
      )
      const daemon = yield* makeDaemonTransport(fixture.runtime, "old", () => Promise.resolve(old), undefined, {
        detect: gui,
        launchctl: fixture.launchctl,
      })
      const error = yield* daemon.request({ op: "list", mode: "pipe" }, true).pipe(Effect.flip)
      expect(error.kind).toBe("protocol")
      expect((yield* fixture.calls()).filter((call) => call[0] !== "print")).toEqual([
        ["bootout", `gui/501/${label("old")}`],
        ["bootstrap", "gui/501", path.join(fixture.runtime, "old.plist")],
        ["bootout", `gui/501/${label("old")}`],
      ])
    }),
  )

function isAlive(pid: number) {
  return Effect.try(() => process.kill(pid, 0)).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  )
}

// Bounded in time, not attempts: the condition waits on real processes.
function waitUntil(condition: () => boolean | Effect.Effect<boolean>) {
  return Effect.gen(function* () {
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline) {
      const value = condition()
      if (typeof value === "boolean" ? value : yield* value) return
      yield* Effect.sleep(10)
    }
    expect("condition").toBe("met before the deadline")
  })
}
