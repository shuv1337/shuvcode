import { describe, expect, test } from "bun:test"
import { existsSync, readdirSync } from "node:fs"
import { writeFile } from "node:fs/promises"
import path from "node:path"
import { binaryPath } from "@opencode/pty"
import { Effect } from "effect"
import { makeDaemonTransport } from "../src/persistent-pty/daemon"
import { choose, detect, label, plist } from "../src/persistent-pty/launch"
import { it } from "./lib/effect"
import { temporaryDirectory } from "./fixture/persistent-pty-daemon"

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

// A stand-in for launchctl that starts and stops the job's program the way launchd would, and logs every call.
const fakeLaunchctl = (directory: string, refuse = false) => `#!${process.execPath}
import { appendFileSync, readFileSync, writeFileSync } from "node:fs"
import { spawn } from "node:child_process"
const args = process.argv.slice(2)
appendFileSync(${JSON.stringify(path.join(directory, "calls"))}, JSON.stringify(args) + "\\n")
if (${refuse}) {
  process.stderr.write("Bootstrap failed: 5: Input/output error\\n")
  process.exit(5)
}
const pid = ${JSON.stringify(path.join(directory, "pid"))}
if (args[0] === "bootstrap") {
  const text = readFileSync(args[2], "utf8")
  writeFileSync(${JSON.stringify(path.join(directory, "plist"))}, text)
  const program = [...text.match(/<key>ProgramArguments<\\/key><array>(.*?)<\\/array>/)[1].matchAll(/<string>(.*?)<\\/string>/g)].map((match) => match[1])
  const child = spawn(program[0], program.slice(1), { detached: true, stdio: "ignore" })
  child.unref()
  writeFileSync(pid, String(child.pid))
}
if (args[0] === "bootout") {
  try { process.kill(Number(readFileSync(pid, "utf8")), "SIGTERM") } catch {}
}
`

const real = process.platform !== "win32" && binaryPath !== undefined && existsSync(binaryPath) ? it.live : it.live.skip

real("starts the daemon as a GUI-domain launchd job and removes the job once it stops", () =>
  Effect.gen(function* () {
    const root = yield* temporaryDirectory()
    const runtime = path.join(root, "runtime")
    const bin = path.join(root, "bin")
    yield* Effect.promise(async () => {
      await Bun.write(path.join(bin, "launchctl"), fakeLaunchctl(root))
      await Bun.$`chmod +x ${path.join(bin, "launchctl")}`
    })
    const previous = process.env.PATH
    process.env.PATH = `${bin}${path.delimiter}${previous ?? ""}`
    yield* Effect.addFinalizer(() => Effect.sync(() => (process.env.PATH = previous)))

    const daemon = yield* makeDaemonTransport(
      runtime,
      "gui-daemon",
      () => Promise.resolve(binaryPath!),
      undefined,
      () => Promise.resolve({ type: "gui", domain: "gui/501", session: "Background" }),
    )
    expect(yield* daemon.request({ op: "list", mode: "pipe" }, true)).toEqual({ type: "processes", processes: [] })

    const calls = () =>
      Bun.file(path.join(root, "calls"))
        .text()
        .then((text) =>
          text
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line) as string[]),
        )
    const started = yield* Effect.promise(calls)
    expect(started).toEqual([["bootstrap", "gui/501", path.join(runtime, "gui-daemon.plist")]])
    // launchd has the definition; the file is gone.
    expect(readdirSync(runtime)).not.toContain("gui-daemon.plist")
    const definition = yield* Effect.promise(() => Bun.file(path.join(root, "plist")).text())
    expect(definition).toContain(
      `<string>${binaryPath}</string><string>daemon</string><string>--runtime-dir</string><string>${runtime}</string>` +
        "<string>--name</string><string>gui-daemon</string>",
    )

    expect(yield* daemon.shutdown).toEqual({ type: "ok" })
    expect((yield* Effect.promise(calls)).at(-1)).toEqual(["bootout", `gui/501/${label("gui-daemon")}`])
  }),
)

real("starts the daemon in the server's own session when launchd refuses the job", () =>
  Effect.gen(function* () {
    const root = yield* temporaryDirectory()
    const bin = path.join(root, "bin")
    yield* Effect.promise(async () => {
      await Bun.write(path.join(bin, "launchctl"), fakeLaunchctl(root, true))
      await Bun.$`chmod +x ${path.join(bin, "launchctl")}`
    })
    const previous = process.env.PATH
    process.env.PATH = `${bin}${path.delimiter}${previous ?? ""}`
    yield* Effect.addFinalizer(() => Effect.sync(() => (process.env.PATH = previous)))

    const daemon = yield* makeDaemonTransport(
      path.join(root, "runtime"),
      "refused-daemon",
      () => Promise.resolve(binaryPath!),
      undefined,
      () => Promise.resolve({ type: "gui", domain: "gui/501", session: "Background" }),
    )
    expect(yield* daemon.request({ op: "list", mode: "pipe" }, true)).toEqual({ type: "processes", processes: [] })
    expect(yield* daemon.shutdown).toEqual({ type: "ok" })
    const calls = yield* Effect.promise(() => Bun.file(path.join(root, "calls")).text())
    expect(calls.trim().split("\n")[0]).toBe(
      JSON.stringify(["bootstrap", "gui/501", path.join(root, "runtime", "refused-daemon.plist")]),
    )
  }),
)

if (process.platform !== "win32")
  it.live("boots the job out when its daemon never becomes ready", () =>
    Effect.gen(function* () {
      const root = yield* temporaryDirectory()
      const bin = path.join(root, "bin")
      const daemonBinary = path.join(root, "old-opencode-pty")
      yield* Effect.promise(async () => {
        await Bun.write(path.join(bin, "launchctl"), fakeLaunchctl(root))
        // Registers like an older release would, then idles.
        await writeFile(
          daemonBinary,
          [
            "#!/bin/sh",
            'mkdir -p "$3/$5"',
            `printf '{"instance_id":"old","pid":%s,"protocol":7,"socket":"none","token":"t","features":[]}' $$ > "$3/$5/service.json"`,
            "exec sleep 30",
          ].join("\n"),
        )
        await Bun.$`chmod +x ${path.join(bin, "launchctl")} ${daemonBinary}`
      })
      const previous = process.env.PATH
      process.env.PATH = `${bin}${path.delimiter}${previous ?? ""}`
      yield* Effect.addFinalizer(() => Effect.sync(() => (process.env.PATH = previous)))

      const daemon = yield* makeDaemonTransport(
        path.join(root, "runtime"),
        "old-daemon",
        () => Promise.resolve(daemonBinary),
        undefined,
        () => Promise.resolve({ type: "gui", domain: "gui/501", session: "Background" }),
      )
      const error = yield* daemon.request({ op: "list", mode: "pipe" }, true).pipe(Effect.flip)
      expect(error.kind).toBe("protocol")
      const calls = yield* Effect.promise(() => Bun.file(path.join(root, "calls")).text())
      expect(
        calls
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as string[]),
      ).toEqual([
        ["bootstrap", "gui/501", path.join(root, "runtime", "old-daemon.plist")],
        ["bootout", `gui/501/${label("old-daemon")}`],
      ])
    }),
  )
