import { describe, expect } from "bun:test"
import path from "path"
import { Effect, Layer } from "effect"
import { TestClock } from "effect/testing"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Location } from "@opencode/core/location"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { AbsolutePath } from "@opencode/core/schema"
import { InstructionBuiltIns } from "@opencode/core/instructions/builtins"
import { SessionID } from "@opencode/schema/session-id"
import { location } from "../fixture/location"
import { tempGlobalLayer } from "../fixture/global"
import { testEffect } from "../lib/effect"
import { readInitial, readUpdate } from "../lib/instructions"

const directory = AbsolutePath.make(FSUtil.resolve("/repo/packages/core"))
const projectDirectory = AbsolutePath.make(FSUtil.resolve("/repo"))
const timestamp = Date.parse("2026-06-03T12:00:00.000Z")
const localDate = (time: number) => new Date(time).toDateString()
const locationLayer = Layer.succeed(
  Location.Service,
  Location.Service.of(
    location(
      { directory },
      { projectDirectory, vcs: { type: "git", store: AbsolutePath.make(FSUtil.resolve("/repo/.git")) } },
    ),
  ),
)
const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([InstructionBuiltIns.node, FSUtil.node, Global.node]), [
    Location.node.replace(locationLayer),
    Global.node.replace(tempGlobalLayer),
  ]),
)

describe("InstructionBuiltIns", () => {
  it.effect("loads location-scoped environment and host-local date instructions", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(timestamp)
      const context = yield* InstructionBuiltIns.Service
      const initialized = yield* readInitial(yield* context.load())

      expect(initialized.text).toBe(
        [
          `Today's date: ${localDate(timestamp)}`,
          "",
          "Here is some useful information about the environment you are running in:",
          "<env>",
          `  Working directory: ${directory}`,
          `  Workspace root folder: ${projectDirectory}`,
          "  Is directory a git repo: yes",
          `  Platform: ${process.platform}`,
          "</env>",
        ].join("\n"),
      )
    }),
  )

  it.live("prepares a separate scratch directory for each local session", () =>
    Effect.gen(function* () {
      const context = yield* InstructionBuiltIns.Service
      const fs = yield* FSUtil.Service
      const global = yield* Global.Service
      const sessionID = SessionID.create()
      const load = (id: SessionID) =>
        context.load({ sessionID: id }).pipe(
          Effect.flatMap(readInitial),
          Effect.map(({ text }) => text.match(/^Use (.+) as this session's scratch directory instead of \/tmp;/m)?.[1]),
          Effect.flatMap(Effect.fromNullishOr),
        )
      const first = yield* load(sessionID)
      const second = yield* load(SessionID.create())
      expect(first).not.toBe(second)
      expect(yield* load(sessionID)).toBe(first)
      for (const directory of [first, second]) {
        expect(path.dirname(path.dirname(directory))).toBe(path.join(global.tmp, "sessions"))
        expect(yield* fs.isDir(directory)).toBe(true)
        if (process.platform !== "win32") {
          expect((yield* fs.stat(directory)).mode & 0o777).toBe(0o700)
          expect((yield* fs.stat(path.dirname(directory))).mode & 0o777).toBe(0o700)
        }
      }
    }),
  )

  it.live("omits and removes the session scratch directory when running on a paired machine", () =>
    Effect.gen(function* () {
      const context = yield* InstructionBuiltIns.Service
      const sessionID = SessionID.create()
      const remoteCwd = { path: "gpu:/work/app", machine: "gpu" }

      const remote = yield* readInitial(yield* context.load({ cwd: remoteCwd, sessionID }))
      expect(remote.values["core/temp-dir"]).toBeUndefined()
      expect(remote.text).not.toContain("scratch directory")

      const local = yield* readInitial(yield* context.load({ sessionID }))
      const scratch = local.values["core/temp-dir"]
      expect(typeof scratch).toBe("string")

      const movedToRemote = yield* readUpdate(yield* context.load({ cwd: remoteCwd, sessionID }), local)
      expect(movedToRemote.values["core/temp-dir"]).toBeUndefined()
      expect(movedToRemote.text).toContain(`The session scratch directory ${scratch} no longer applies.`)

      const movedBack = yield* readUpdate(yield* context.load({ sessionID }), movedToRemote)
      expect(movedBack.values["core/temp-dir"]).toBe(scratch)
      expect(movedBack.text).toContain(
        `Use ${scratch} as this session's scratch directory instead of /tmp; it is pre-created, private to this user and approved for external access.`,
      )
    }),
  )

  it.effect("updates the date without repeating unchanged environment instructions", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(timestamp)
      const context = yield* InstructionBuiltIns.Service
      const initialized = yield* readInitial(yield* context.load())

      yield* TestClock.setTime(timestamp + 24 * 60 * 60 * 1000)
      const refreshed = yield* readUpdate(yield* context.load(), initialized)

      expect(refreshed.text).toBe(`Today's date is now: ${localDate(timestamp + 24 * 60 * 60 * 1000)}`)
    }),
  )

  it.effect("does not update again within the same local calendar day", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(timestamp)
      const context = yield* InstructionBuiltIns.Service
      const initialized = yield* readInitial(yield* context.load())

      yield* TestClock.setTime(timestamp + 60 * 60 * 1000)
      expect((yield* readUpdate(yield* context.load(), initialized)).changed).toBe(false)
    }),
  )
})
