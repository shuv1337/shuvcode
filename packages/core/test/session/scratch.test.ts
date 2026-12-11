import { expect } from "bun:test"
import path from "path"
import { symlink } from "node:fs/promises"
import { Clock, Context, Deferred, Effect, Exit, Layer, Logger, Scope } from "effect"
import { TestClock } from "effect/testing"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Database } from "@opencode/core/database/database"
import { Job } from "@opencode/core/job"
import { SessionScratch } from "@opencode/core/session/scratch"
import { SessionStore } from "@opencode/core/session/store"
import { SessionID } from "@opencode/schema/session-id"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { tmpdirScoped } from "../fixture/tmpdir"
import { trackSleeps } from "../lib/clock"
import { testEffect } from "../lib/effect"
import { waitUntil } from "../lib/eventually"

const it = testEffect(AppNodeBuilder.build(FSUtil.node))
const DAY = 24 * 60 * 60 * 1000
const now = new Date("2026-06-03T12:00:00.000Z")

const setup = Effect.gen(function* () {
  const fs = yield* FSUtil.Service
  const tmp = (yield* tmpdirScoped()).path
  const root = SessionScratch.root(tmp, "primary")
  const prepare = (sessionID = SessionID.create()) =>
    SessionScratch.prepare(fs, root, sessionID).pipe(Effect.flatMap(Effect.fromNullishOr))
  const touch = (file: string, daysAgo: number) => {
    const time = new Date(now.getTime() - DAY * daysAgo)
    return fs.utimes(file, time, time)
  }
  yield* TestClock.setTime(now.getTime())
  return { fs, tmp, root, prepare, touch }
})

it.effect("sweeps old session directories, including empty ones, but keeps fresh and active sessions", () =>
  Effect.gen(function* () {
    const { fs, tmp, root, prepare, touch } = yield* setup
    const stale = yield* prepare()
    const empty = yield* prepare()
    const fresh = yield* prepare()
    const activeID = SessionID.create()
    const active = yield* prepare(activeID)
    const nested = yield* prepare()
    const reopenedID = SessionID.create()
    const reopened = yield* prepare(reopenedID)
    const unrelated = path.join(tmp, "images")
    const unowned = path.join(path.dirname(stale), "notes")
    yield* fs.ensureDir(unrelated)
    yield* fs.ensureDir(unowned)
    const oldFile = path.join(stale, "notes.txt")
    yield* fs.writeFileString(oldFile, "old")
    const child = path.join(nested, "working")
    yield* fs.ensureDir(child)
    const recentFile = path.join(child, "notes.txt")
    yield* fs.writeFileString(recentFile, "keep")
    yield* touch(recentFile, 0.5)
    for (const entry of [stale, oldFile, empty, nested, child, active, reopened, unrelated, unowned]) {
      yield* touch(entry, 2)
    }
    yield* prepare(reopenedID)

    yield* SessionScratch.sweep(fs, root, Effect.succeed([activeID]))

    expect(yield* fs.exists(stale)).toBe(false)
    expect(yield* fs.exists(empty)).toBe(false)
    for (const directory of [fresh, nested, active, reopened, unrelated, unowned]) {
      expect(yield* fs.isDir(directory)).toBe(true)
    }
    expect(yield* fs.readFileString(recentFile)).toBe("keep")
  }),
)

it.effect("does not follow directory links in a scratch tree or use links as session directories", () =>
  Effect.gen(function* () {
    const { fs, tmp, root, prepare } = yield* setup
    const stale = yield* prepare()
    const linkedID = SessionID.create()
    const linked = yield* prepare(linkedID)
    const outside = path.join(tmp, "outside")
    const data = path.join(outside, "keep.txt")
    yield* fs.ensureDir(outside)
    yield* fs.writeFileString(data, "outside")
    yield* fs.remove(linked, { recursive: true })
    // Junctions do not require symlink privileges on Windows.
    yield* Effect.promise(() => symlink(outside, linked, "junction"))
    yield* Effect.promise(() => symlink(outside, path.join(stale, "external"), "junction"))
    const afterLinkCreation = Date.now()
    yield* TestClock.setTime(afterLinkCreation + 2 * DAY)
    const recent = new Date(afterLinkCreation + 1.5 * DAY)
    yield* fs.utimes(data, recent, recent)

    yield* SessionScratch.sweep(fs, root, Effect.succeed([]))
    yield* SessionScratch.remove(fs, root, linkedID)

    expect(yield* fs.exists(stale)).toBe(false)
    expect((yield* fs.lstat(linked)).type).toBe("SymbolicLink")
    expect(yield* fs.readFileString(data)).toBe("outside")
  }),
)

it.effect("leaves a linked scratch root alone and removes only the targeted session otherwise", () =>
  Effect.gen(function* () {
    const { fs, tmp, root, prepare, touch } = yield* setup
    const deletedID = SessionID.create()
    const deleted = yield* prepare(deletedID)
    const kept = yield* prepare()
    yield* SessionScratch.remove(fs, root, deletedID)
    yield* SessionScratch.remove(fs, root, deletedID)
    expect(yield* fs.exists(deleted)).toBe(false)
    expect(yield* fs.isDir(kept)).toBe(true)

    const outside = path.join(tmp, "outside")
    yield* prepare(deletedID)
    yield* touch(deleted, 2)
    yield* fs.rename(root, outside)
    yield* Effect.promise(() => symlink(outside, root, "junction"))

    yield* SessionScratch.sweep(fs, root, Effect.succeed([]))
    yield* SessionScratch.remove(fs, root, deletedID)
    expect(yield* SessionScratch.prepare(fs, root, deletedID)).toBeUndefined()
    expect(yield* fs.isDir(path.join(outside, path.basename(deleted)))).toBe(true)
  }),
)

it.effect("recreates the shared temp root when the OS removed it", () =>
  Effect.gen(function* () {
    const { fs, tmp } = yield* setup
    const temp = path.join(tmp, "removed-by-os")
    const root = SessionScratch.root(temp, "primary")
    const sessionID = SessionID.create()
    const directory = yield* SessionScratch.prepare(fs, root, sessionID).pipe(Effect.flatMap(Effect.fromNullishOr))
    yield* fs.remove(temp, { recursive: true })

    expect(yield* SessionScratch.prepare(fs, root, sessionID)).toBe(directory)
    expect(yield* fs.isDir(directory)).toBe(true)
  }),
)

it.effect("keeps scratch for claimed sessions and running jobs in this database", () =>
  Effect.gen(function* () {
    const { fs, tmp, touch } = yield* setup
    const database = Database.configured({ path: path.join(tmp, "first.db") })
    const secondary = yield* Database.Service.pipe(
      Effect.provide(AppNodeBuilder.build(Database.configured({ path: path.join(tmp, "second.db") }))),
    )
    const claimed = SessionID.create()
    const running = SessionID.create()
    const parent = SessionID.create()
    const child = SessionID.create()
    const completed = SessionID.create()
    // Seed directories before starting the cleanup node, using the same DB in a separate layer build.
    const primaryKey = yield* Database.Service.pipe(
      Effect.provide(AppNodeBuilder.build(database)),
      Effect.map((database) => database.storageKey),
      Effect.flatMap(Effect.fromNullishOr),
    )
    const root = SessionScratch.root(tmp, primaryKey)
    const foreign = SessionScratch.root(tmp, yield* Effect.fromNullishOr(secondary.storageKey))
    const prepare = (root: string, id: SessionID) =>
      SessionScratch.prepare(fs, root, id).pipe(
        Effect.flatMap(Effect.fromNullishOr),
        Effect.tap((dir) => touch(dir, 2)),
      )
    const keep = yield* Effect.forEach([claimed, running, parent, child], (id) => prepare(root, id))
    const stale = yield* prepare(root, completed)
    const other = yield* prepare(foreign, completed)

    const cleanup = AppNodeBuilder.build(LayerNode.group([SessionScratch.node, Database.node]), [
      Database.node.replace(database),
      Global.node.replace(Global.layerWith({ tmp })),
      SessionStore.node.replace(Layer.mock(SessionStore.Service, { listSuspended: () => Effect.succeed([claimed]) })),
      Job.node.replace(
        Layer.mock(Job.Service, {
          backgroundJobs: Effect.succeed([
            { kind: "codemode", id: "running", sessionID: running, status: "running", time: { started: 1 } },
            {
              kind: "subagent",
              id: "subagent",
              sessionID: parent,
              childSessionID: child,
              status: "running",
              time: { started: 1 },
              agent: "build",
              description: "Working",
            },
            { kind: "codemode", id: "completed", sessionID: completed, status: "completed", time: { started: 1 } },
          ] as const),
        }),
      ),
    ])
    const sleeps = yield* trackSleeps
    yield* waitUntil(Effect.sync(() => sleeps.pending() === 1)).pipe(
      Effect.provide(cleanup),
      Effect.provideService(Clock.Clock, sleeps.clock),
    )
    expect(yield* fs.exists(stale)).toBe(false)
    for (const directory of [...keep, other]) expect(yield* fs.isDir(directory)).toBe(true)
  }),
)

it.live("disposes only the closing in-memory database's scratch, after its jobs stop", () =>
  Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    const tmp = (yield* tmpdirScoped()).path
    const layer = AppNodeBuilder.build(LayerNode.group([SessionScratch.node, Database.node, Job.node]), [
      Global.node.replace(Global.layerWith({ tmp })),
    ])
    const parent = yield* Scope.Scope
    const firstScope = yield* Scope.fork(parent)
    const secondScope = yield* Scope.fork(parent)
    const first = yield* Layer.buildWithScope(layer, firstScope)
    // Fresh builds have independent databases, even when using the same layer definition and temp root.
    const second = yield* Layer.buildWithScope(layer, secondScope)
    const prepare = (storageKey: string | undefined) =>
      Effect.gen(function* () {
        const root = SessionScratch.root(tmp, yield* Effect.fromNullishOr(storageKey))
        const directory = yield* SessionScratch.prepare(fs, root, SessionID.create()).pipe(
          Effect.flatMap(Effect.fromNullishOr),
        )
        return { root, directory }
      })
    const closing = yield* prepare(Context.get(first, Database.Service).storageKey)
    const remaining = yield* prepare(Context.get(second, Database.Service).storageKey)
    const started = yield* Deferred.make<void>()
    const jobs = Context.get(first, Job.Service)
    let scratchPresentAtJobShutdown: boolean | undefined
    yield* jobs.start({
      id: "scratch-worker",
      type: "test",
      run: Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Effect.never),
        Effect.ensuring(
          fs
            .isDir(closing.directory)
            .pipe(Effect.andThen((exists) => Effect.sync(() => (scratchPresentAtJobShutdown = exists)))),
        ),
      ),
    })
    yield* Deferred.await(started)

    yield* Scope.close(firstScope, Exit.void)
    expect(scratchPresentAtJobShutdown).toBe(true)
    expect(yield* fs.exists(closing.root)).toBe(false)
    expect(yield* fs.isDir(remaining.directory)).toBe(true)
  }),
)

it.effect("logs a failed sweep and sweeps again on the next hourly tick", () =>
  Effect.gen(function* () {
    const { fs, tmp, touch } = yield* setup
    const database = yield* Database.Service.pipe(
      Effect.provide(AppNodeBuilder.build(Database.configured({ path: path.join(tmp, "sweep.db") }))),
    )
    const root = SessionScratch.root(tmp, yield* Effect.fromNullishOr(database.storageKey))
    const stale = yield* SessionScratch.prepare(fs, root, SessionID.create()).pipe(Effect.flatMap(Effect.fromNullishOr))
    yield* touch(stale, 2)
    const warnings: unknown[] = []
    const defect = new Error("scratch sweep defect")
    let fail = true
    const observed: FSUtil.Interface = {
      ...fs,
      readDirectoryEntries: (directory) =>
        Effect.suspend(() => {
          if (directory !== root || !fail) return fs.readDirectoryEntries(directory)
          fail = false
          return Effect.die(defect)
        }),
    }
    const cleanup = AppNodeBuilder.build(SessionScratch.node, [
      Database.node.replace(Layer.succeed(Database.Service, database)),
      FSUtil.node.replace(Layer.succeed(FSUtil.Service, observed)),
      Global.node.replace(Global.layerWith({ tmp })),
      SessionStore.node.replace(Layer.mock(SessionStore.Service, { listSuspended: () => Effect.succeed([]) })),
      Job.node.replace(Layer.mock(Job.Service, { backgroundJobs: Effect.succeed([]) })),
    ])
    const logger = Logger.make(({ logLevel, message }) => {
      if (logLevel === "Warn") warnings.push(message)
    })
    const sleeps = yield* trackSleeps
    yield* Effect.gen(function* () {
      yield* waitUntil(Effect.sync(() => warnings.length > 0))
      expect(warnings).toEqual([["failed to sweep session scratch directories", { defect }]])
      expect(yield* fs.isDir(stale)).toBe(true)
      yield* waitUntil(Effect.sync(() => sleeps.pending() === 1))
      yield* TestClock.adjust("1 hour")
      yield* waitUntil(fs.exists(stale).pipe(Effect.map((exists) => !exists)))
    }).pipe(
      Effect.provide(cleanup),
      Effect.provide(Logger.layer([logger])),
      Effect.provideService(Clock.Clock, sleeps.clock),
    )
    expect(yield* fs.exists(stale)).toBe(false)
  }),
)
