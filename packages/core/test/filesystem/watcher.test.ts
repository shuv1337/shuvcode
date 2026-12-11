import { $ } from "bun"
import { describe, expect } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Deferred, Duration, Effect, Fiber, Layer, Logger, Option, Schedule, Stream } from "effect"
import { TestClock } from "effect/testing"
import { Config } from "@opencode/core/config"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Bus } from "@opencode/core/bus"
import { FSUtil } from "@opencode/util/fs-util"
import { LocationWatcher } from "@opencode/core/filesystem/location-watcher"
import { LocationWatcherPolicy } from "@opencode/core/filesystem/location-watcher-policy"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { FileSystem } from "@opencode/schema/filesystem"
import { Document, Event, Info, type Entry } from "@opencode/schema/config"
import { Location } from "@opencode/core/location"
import { Plugin } from "@opencode/core/plugin"
import { PluginSupervisor } from "@opencode/core/plugin/supervisor"
import { AbsolutePath } from "@opencode/core/schema"
import { ConfigObservers } from "@opencode/core/config/plugin/observers"
import { initRepo } from "../fixture/git"
import { location } from "../fixture/location"
import { tmpdir, tmpdirScoped } from "../fixture/tmpdir"
import { advance } from "../lib/clock"
import { testEffect } from "../lib/effect"
import { waitUntil } from "../lib/eventually"
import { host } from "../plugin/host"

type WatcherEvent = { file: string; event: "add" | "change" | "unlink" }
const describeNative = process.env.CI ? describe.skip : describe

const it = testEffect(AppNodeBuilder.build(LayerNode.group([FSUtil.node, Bus.node])))

const configLayer = Config.testLayer()

function withNative(native: Watcher.NativeInterface) {
  return Effect.provide(Watcher.layer().pipe(Layer.provide(Layer.succeed(Watcher.Native, native))))
}

function countingNative() {
  const counts = { subscribes: 0, unsubscribes: 0 }
  const native: Watcher.NativeInterface = {
    subscribe: () =>
      Effect.sync(() => {
        counts.subscribes++
        return {
          unsubscribe: () => {
            counts.unsubscribes++
            return Promise.resolve()
          },
        }
      }),
  }
  return { native, counts }
}

describe("Watcher lifecycle", () => {
  it.live("ends the stream without logging an error when the watched directory is missing", () => {
    const errors: unknown[] = []
    const logger = Logger.make(({ logLevel, message }) => {
      if (logLevel === "Error") errors.push(message)
    })
    return withTmp((directory) =>
      Effect.gen(function* () {
        const watcher = yield* Watcher.Service
        const updates = yield* watcher.subscribe({ path: path.join(directory, "missing", "a.ts"), type: "file" })
        expect(Option.isNone(yield* Stream.runHead(updates))).toBe(true)
        expect(errors).toEqual([])
      }).pipe(Effect.provide(AppNodeBuilder.build(Watcher.node)), Effect.provide(Logger.layer([logger]))),
    )
  })

  it.live("still logs an error when watching fails for a reason other than ENOENT", () => {
    const errors: unknown[] = []
    const logger = Logger.make(({ logLevel, message }) => {
      if (logLevel === "Error") errors.push(message)
    })
    return withTmp((directory) =>
      Effect.gen(function* () {
        const watcher = yield* Watcher.Service
        const updates = yield* watcher.subscribe({
          path: path.join(directory, "bad\0dir", "a.ts"),
          type: "file",
        })
        expect(Option.isNone(yield* Stream.runHead(updates))).toBe(true)
        expect(errors).toHaveLength(1)
      }).pipe(Effect.provide(AppNodeBuilder.build(Watcher.node)), Effect.provide(Logger.layer([logger]))),
    )
  })

  it.effect("signals readiness after acquisition and buffers updates published by the ready callback", () =>
    Effect.gen(function* () {
      const publish = yield* Deferred.make<(update: Watcher.Update) => void>()
      const acquired = yield* Deferred.make<void>()
      const counts = { ready: 0, closed: 0 }
      yield* Effect.gen(function* () {
        const watcher = yield* Watcher.Service
        const consumer = yield* watcher
          .subscribe(
            { path: "/shared", type: "entries", names: ["opencode.json"] },
            Effect.gen(function* () {
              counts.ready++
              const notify = yield* Deferred.await(publish)
              notify({ path: "/shared/opencode.json", type: "create" })
            }),
          )
          .pipe(Effect.flatMap(Stream.runHead), Effect.forkScoped({ startImmediately: true }))
        yield* Deferred.await(publish)
        expect(counts.ready).toBe(0)
        yield* Deferred.succeed(acquired, undefined)
        expect(Option.getOrUndefined(yield* Fiber.join(consumer))).toEqual({
          path: "/shared/opencode.json",
          type: "create",
        })
        expect(counts).toEqual({ ready: 1, closed: 1 })
      }).pipe(
        withNative({
          subscribe: (input) =>
            Deferred.succeed(publish, input.publish).pipe(
              Effect.andThen(Deferred.await(acquired)),
              Effect.as({
                unsubscribe: async () => {
                  counts.closed++
                },
              }),
            ),
        }),
      )
    }),
  )

  it.effect("does not signal readiness for an unavailable native watch", () => {
    const counts = { ready: 0 }
    return Effect.gen(function* () {
      const watcher = yield* Watcher.Service
      const stream = yield* watcher.subscribe(
        { path: "/unavailable", type: "directory" },
        Effect.sync(() => {
          counts.ready++
        }),
      )
      yield* Stream.runDrain(stream)
      expect(counts.ready).toBe(0)
    }).pipe(withNative({ subscribe: () => Effect.undefined }))
  })

  it.live("watches only named immediate entries, including missing directories", () =>
    Effect.acquireDisposable(Effect.promise(() => tmpdir())).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const native = yield* Watcher.Native
          const events: Watcher.Update[] = []
          yield* Effect.acquireRelease(
            native.subscribe({
              type: "entries",
              target: tmp.path,
              names: ["opencode.json", ".opencode"],
              ignore: [],
              publish: (update) => events.push(update),
            }),
            (subscription) => Effect.promise(() => subscription?.unsubscribe() ?? Promise.resolve()),
          )
          yield* Effect.promise(async () => {
            await fs.mkdir(path.join(tmp.path, "nested"))
            await fs.writeFile(path.join(tmp.path, "nested", "opencode.json"), "ignored")
            await fs.writeFile(path.join(tmp.path, "opencode.jsonc"), "ignored")
            await fs.writeFile(path.join(tmp.path, "opencode.json"), "first")
          })
          yield* Effect.sync(() => events.length).pipe(
            Effect.filterOrFail((count) => count > 0),
            Effect.retry(Schedule.spaced("10 millis")),
            Effect.timeout("1 second"),
          )
          expect(events.every((update) => update.path === path.join(tmp.path, "opencode.json"))).toBe(true)
          yield* Effect.sleep("10 millis")
          yield* Effect.promise(() => fs.mkdir(path.join(tmp.path, ".opencode")))
          yield* Effect.sync(() => events.some((update) => update.path === path.join(tmp.path, ".opencode"))).pipe(
            Effect.filterOrFail(Boolean),
            Effect.retry(Schedule.spaced("10 millis")),
            Effect.timeout("1 second"),
          )
        }).pipe(Effect.provide(Watcher.nativeLayer)),
      ),
    ),
  )

  it.effect("interrupting a consumer interrupts a pending acquisition", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>()
      const interrupted = yield* Deferred.make<void>()
      const counts = { ready: 0 }
      yield* Effect.gen(function* () {
        const watcher = yield* Watcher.Service
        const consumer = yield* watcher
          .subscribe(
            { path: "/pending", type: "directory" },
            Effect.sync(() => {
              counts.ready++
            }),
          )
          .pipe(Effect.flatMap(Stream.runDrain), Effect.forkScoped({ startImmediately: true }))
        yield* Deferred.await(started)
        yield* Fiber.interrupt(consumer)
        expect(yield* Deferred.isDone(interrupted)).toBe(true)
        expect(counts.ready).toBe(0)
      }).pipe(
        withNative({
          subscribe: () =>
            Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
            ),
        }),
      )
    }),
  )

  it.effect("shares equivalent entry sets and releases exactly once after the final consumer", () => {
    const { native, counts } = countingNative()
    return Effect.gen(function* () {
      const watcher = yield* Watcher.Service
      const consume = (names: string[]) =>
        watcher
          .subscribe({ path: "/shared", type: "entries", names })
          .pipe(Effect.flatMap(Stream.runDrain), Effect.forkScoped({ startImmediately: true }))
      const first = yield* consume(["opencode.json", ".opencode", "opencode.json"])
      const second = yield* consume([".opencode", "opencode.json"])
      yield* Effect.yieldNow
      expect(counts.subscribes).toBe(1)

      yield* Fiber.interrupt(first)
      expect(counts.unsubscribes).toBe(0)

      yield* Fiber.interrupt(second)
      expect(counts.subscribes).toBe(1)
      expect(counts.unsubscribes).toBe(1)
    }).pipe(withNative(native))
  })

  it.effect("scope shutdown releases an active subscription exactly once", () => {
    const { native, counts } = countingNative()
    return Effect.gen(function* () {
      const consumer = yield* Effect.gen(function* () {
        const watcher = yield* Watcher.Service
        const updates = yield* watcher.subscribe({ path: "/active", type: "directory" })
        const consumer = yield* updates.pipe(Stream.runDrain, Effect.forkScoped({ startImmediately: true }))
        yield* Effect.yieldNow
        expect(counts.subscribes).toBe(1)
        expect(counts.unsubscribes).toBe(0)
        return consumer
      }).pipe(withNative(native))
      // Closing the layer scope tears the native subscription down while the
      // consumer still holds a reference; the consumer's own release as its
      // stream ends must not tear it down a second time.
      yield* Fiber.join(consumer)
      expect(counts.unsubscribes).toBe(1)
    })
  })
})

const recoveryRoot = path.resolve("watcher-root")
const recoveryTarget = { path: recoveryRoot, type: "directory" } as const

function recoveringNative() {
  const state = { identity: "old" as string | undefined, checks: 0, releases: 0 }
  const callbacks: ((update: Watcher.Update) => void)[] = []
  const statRoot = () =>
    Effect.sync(() => {
      state.checks++
      return state.identity
    })
  const subscribe: Watcher.NativeInterface["subscribe"] = (input) =>
    Effect.sync(() => {
      callbacks.push(input.publish)
      return {
        unsubscribe: async () => {
          state.releases++
        },
      }
    })
  return { state, callbacks, native: { statRoot, subscribe } }
}

const recordWatch = Effect.fnUntraced(function* (target: Watcher.WatchInput = recoveryTarget) {
  const watcher = yield* Watcher.Service
  const ready = yield* Deferred.make<void>()
  const events: Watcher.Update[] = []
  const stream = yield* watcher.subscribe(target, Deferred.succeed(ready, undefined))
  const fiber = yield* stream.pipe(
    Stream.runForEach((update) =>
      Effect.sync(() => {
        events.push(update)
      }),
    ),
    Effect.forkScoped({ startImmediately: true }),
  )
  yield* Deferred.await(ready)
  return { events, fiber }
})

describe("Watcher root recovery", () => {
  it.effect("rebinds one shared handle and tells both existing subscribers", () => {
    const fake = recoveringNative()
    return Effect.gen(function* () {
      const first = yield* recordWatch()
      const second = yield* recordWatch()
      fake.state.identity = "new"
      yield* TestClock.adjust("1 second")
      expect(fake.callbacks).toHaveLength(2)
      expect(fake.state.releases).toBe(1)
      const expected: Watcher.Update[] = [{ path: recoveryRoot, type: "update" }]
      expect(first.events).toEqual(expected)
      expect(second.events).toEqual(expected)
    }).pipe(withNative(fake.native))
  })

  it.effect("parks a missing root and reports each named entry when it returns", () => {
    const fake = recoveringNative()
    return Effect.gen(function* () {
      const watch = yield* recordWatch({ path: recoveryRoot, type: "entries", names: ["foo", "bar"] })
      fake.state.identity = undefined
      yield* TestClock.adjust("2 seconds")
      expect(fake.state.releases).toBe(1)
      expect(fake.callbacks).toHaveLength(1)
      fake.state.identity = "new"
      yield* TestClock.adjust("1 second")
      expect(watch.events).toEqual([
        { path: path.join(recoveryRoot, "bar"), type: "delete" },
        { path: path.join(recoveryRoot, "foo"), type: "delete" },
        { path: path.join(recoveryRoot, "bar"), type: "update" },
        { path: path.join(recoveryRoot, "foo"), type: "update" },
      ])
    }).pipe(withNative(fake.native))
  })

  it.effect("retires an attachment whose inode changes before validation", () =>
    Effect.gen(function* () {
      const fake = recoveringNative()
      const started = yield* Deferred.make<void>()
      const resume = yield* Deferred.make<void>()
      const native = {
        ...fake.native,
        subscribe: (input: Parameters<Watcher.NativeInterface["subscribe"]>[0]) =>
          fake.callbacks.length === 1
            ? Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Deferred.await(resume)),
                Effect.andThen(fake.native.subscribe(input)),
              )
            : fake.native.subscribe(input),
      }
      yield* Effect.gen(function* () {
        const watch = yield* recordWatch()
        fake.state.identity = "intermediate"
        yield* TestClock.adjust("1 second")
        expect(yield* Deferred.isDone(started)).toBe(true)
        fake.state.identity = "new"
        yield* Deferred.succeed(resume, undefined)
        yield* Effect.yieldNow
        expect(watch.events).toEqual([])
        yield* TestClock.adjust("1 second")
        expect(fake.callbacks).toHaveLength(3)
        expect(fake.state.releases).toBe(2)
        expect(watch.events).toEqual([{ path: recoveryRoot, type: "update" }])
      }).pipe(withNative(native))
    }),
  )

  it.effect("checks an unchanged root only once per tick regardless of its watch types", () => {
    const fake = recoveringNative()
    return Effect.gen(function* () {
      const first = yield* recordWatch()
      const second = yield* recordWatch({ path: path.join(recoveryRoot, "test"), type: "file" })
      const initial = fake.state.checks
      yield* TestClock.adjust("3 seconds")
      expect(fake.state.checks - initial).toBe(3)
      expect(fake.callbacks).toHaveLength(2)
      expect(fake.state.releases).toBe(0)
      expect([...first.events, ...second.events]).toEqual([])
      yield* Fiber.interrupt(first.fiber)
      yield* Fiber.interrupt(second.fiber)
      const final = fake.state.checks
      yield* TestClock.adjust("3 seconds")
      expect(fake.state.checks).toBe(final)
    }).pipe(withNative(fake.native))
  })

  it.effect("releases a new handle if the last holder closes during rebind validation", () =>
    Effect.gen(function* () {
      const fake = recoveringNative()
      const validating = yield* Deferred.make<void>()
      const native = {
        ...fake.native,
        statRoot: () =>
          fake.callbacks.length === 2
            ? Deferred.succeed(validating, undefined).pipe(Effect.andThen(Effect.never))
            : fake.native.statRoot(),
      }
      yield* Effect.gen(function* () {
        const watch = yield* recordWatch()
        fake.state.identity = "new"
        yield* TestClock.adjust("1 second")
        expect(yield* Deferred.isDone(validating)).toBe(true)
        yield* Fiber.interrupt(watch.fiber)
        expect(fake.state.releases).toBe(2)
        expect(watch.events).toEqual([])
      }).pipe(withNative(native))
    }),
  )

  it.effect("drops callbacks from a retired generation", () => {
    const fake = recoveringNative()
    return Effect.gen(function* () {
      const target = { path: path.join(recoveryRoot, "watched"), type: "file" } as const
      const watch = yield* recordWatch(target)
      fake.state.identity = "new"
      yield* TestClock.adjust("1 second")
      fake.callbacks[0]?.({ path: target.path, type: "delete" })
      fake.callbacks[1]?.({ path: target.path, type: "create" })
      yield* Effect.yieldNow
      expect(watch.events).toEqual([
        { path: target.path, type: "update" },
        { path: target.path, type: "create" },
      ])
    }).pipe(withNative(fake.native))
  })

  it.effect("keeps polling other watch roots after an individual root's check defects", () => {
    const fake = recoveringNative()
    const other = path.join(recoveryRoot, "other")
    let fail = false
    return Effect.gen(function* () {
      const first = yield* recordWatch()
      const second = yield* recordWatch({ path: other, type: "directory" })
      fake.state.identity = "new"
      fail = true
      yield* TestClock.adjust("1 second")
      expect(first.events).toEqual([])
      expect(second.events).toEqual([{ path: other, type: "update" }])
      fail = false
      yield* TestClock.adjust("1 second")
      expect(first.events).toEqual([{ path: recoveryRoot, type: "update" }])
    }).pipe(
      withNative({
        ...fake.native,
        statRoot: (root: string) =>
          fail && root === recoveryRoot ? Effect.die("failed root check") : fake.native.statRoot(),
      } satisfies Watcher.NativeInterface),
    )
  })

  it.live("releases Parcel's cached callbacks for a directory and its symlink before rebinding", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const root = path.join(tmp.path, "root")
      const alias = path.join(tmp.path, "alias")
      const replacement = path.join(tmp.path, "new")
      yield* Effect.promise(async () => {
        await fs.mkdir(root)
        await fs.mkdir(replacement)
        await fs.symlink(root, alias, "junction")
      })
      const direct = yield* recordWatch({ path: root, type: "directory" }).pipe(Effect.timeout("5 seconds"))
      const linked = yield* recordWatch({ path: alias, type: "directory" }).pipe(Effect.timeout("5 seconds"))
      yield* Effect.promise(async () => {
        await fs.rename(root, path.join(tmp.path, "retired"))
        await fs.rename(replacement, root)
      })
      yield* waitUntil(
        Effect.sync(
          () =>
            direct.events.some((event) => event.path === root && event.type === "update") &&
            linked.events.some((event) => event.path === alias && event.type === "update"),
        ),
      )
      yield* Effect.promise(() => fs.writeFile(path.join(root, "after.txt"), "new"))
      yield* waitUntil(
        Effect.sync(
          () =>
            direct.events.some((event) => event.path === path.join(root, "after.txt")) &&
            linked.events.some((event) => event.path === path.join(alias, "after.txt")),
        ),
      )
    }).pipe(Effect.provide(AppNodeBuilder.build(Watcher.node))),
  )

  it.effect("reattaches a retired Parcel holder when the original root returns before the poll", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const root = path.join(tmp.path, "root")
      const retired = path.join(tmp.path, "retired")
      const replacement = path.join(tmp.path, "replacement")
      yield* Effect.promise(async () => {
        await fs.mkdir(root)
        await fs.mkdir(replacement)
      })
      const first = yield* recordWatch({ path: root, type: "directory" })
      yield* Effect.promise(async () => {
        await fs.rename(root, retired)
        await fs.rename(replacement, root)
      })
      const second = yield* recordWatch({ path: root, type: "directory", ignore: ["unrelated"] })
      yield* Effect.promise(async () => {
        await fs.rename(root, replacement)
        await fs.rename(retired, root)
      })
      // The native handles for both subscribers must be attached before the next write.
      yield* advance(() => [first, second].every((watch) => watch.events.some(Watcher.isRootChange)))
      const file = path.join(root, "after.txt")
      yield* Effect.promise(() => fs.writeFile(file, "new"))
      yield* waitUntil(
        Effect.sync(() => [first, second].every((watch) => watch.events.some((update) => update.path === file))),
      )
    }).pipe(Effect.provide(AppNodeBuilder.build(Watcher.node))),
  )
})

function provide(
  directory: string,
  vcs?: Location.Interface["vcs"],
  watcher?: Layer.Layer<Watcher.Service>,
  config: Layer.Layer<Config.Service> = configLayer,
  plugins?: LayerNode.Replacement,
  replacements: LayerNode.Replacements = [],
) {
  const locationLayer = Layer.succeed(
    Location.Service,
    Location.Service.of(location({ directory: AbsolutePath.make(directory) }, { vcs })),
  )
  const built = AppNodeBuilder.build(
    LayerNode.group([PluginSupervisor.node, LocationWatcher.node, LocationWatcherPolicy.node, Bus.node, Config.node]),
    [
      Config.node.replace(config),
      Location.node.replace(locationLayer),
      plugins ?? PluginSupervisor.node.replace(Layer.empty),
      ...(watcher ? ([Watcher.node.replace(watcher)] as const) : []),
      ...replacements,
    ],
  )
  return Effect.provide(built)
}

function withTmp<A, E, R>(
  f: (directory: string, vcs?: Location.Interface["vcs"]) => Effect.Effect<A, E, R>,
  options?: {
    vcs?: "git" | "hg"
    init?: (directory: string) => Promise<void>
    watcher?: Layer.Layer<Watcher.Service>
    config?: Layer.Layer<Config.Service>
    plugins?: LayerNode.Replacement
    replacements?: LayerNode.Replacements
  },
) {
  return Effect.acquireRelease(
    Effect.promise(async () => {
      const tmp = await tmpdir()
      if (options?.vcs === "hg") {
        await fs.mkdir(path.join(tmp.path, ".hg"))
        return { tmp, vcs: { type: "hg" as const, store: AbsolutePath.make(path.join(tmp.path, ".hg")) } }
      }
      if (options?.vcs !== "git") return { tmp, vcs: undefined }
      await initRepo(tmp.path)
      await options.init?.(tmp.path)
      return { tmp, vcs: { type: "git" as const, store: AbsolutePath.make(path.join(tmp.path, ".git")) } }
    }),
    ({ tmp }) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
  ).pipe(
    Effect.flatMap(({ tmp, vcs }) =>
      f(tmp.path, vcs).pipe(
        provide(
          tmp.path,
          vcs,
          options?.watcher,
          options?.config ?? configLayer,
          options?.plugins,
          options?.replacements,
        ),
      ),
    ),
  )
}

describe("LocationWatcher subscriptions", () => {
  it.live("watches only exact Git branch metadata", () => {
    const subscriptions: Watcher.WatchInput[] = []
    const watcher = Layer.succeed(
      Watcher.Service,
      Watcher.Service.of({
        subscribe: (input) => Effect.sync(() => subscriptions.push(input)).pipe(Effect.as(Stream.empty)),
      }),
    )
    return withTmp(
      (directory) =>
        Effect.gen(function* () {
          yield* LocationWatcher.Service
          yield* Effect.sync(() => subscriptions.length).pipe(
            Effect.filterOrFail((count) => count > 0),
            Effect.retry(Schedule.spaced("10 millis")),
          )
          yield* Effect.sleep("10 millis")
          expect(subscriptions).toEqual([{ path: path.join(directory, ".git", "HEAD"), type: "file" }])
        }),
      { vcs: "git", watcher },
    )
  })

  it.live("watches only exact Hg branch metadata", () => {
    const subscriptions: Watcher.WatchInput[] = []
    const watcher = Layer.succeed(
      Watcher.Service,
      Watcher.Service.of({
        subscribe: (input) => Effect.sync(() => subscriptions.push(input)).pipe(Effect.as(Stream.empty)),
      }),
    )
    return withTmp(
      (directory) =>
        Effect.gen(function* () {
          yield* LocationWatcher.Service
          yield* Effect.sync(() => subscriptions.length).pipe(
            Effect.filterOrFail((count) => count > 0),
            Effect.retry(Schedule.spaced("10 millis")),
          )
          yield* Effect.sleep("10 millis")
          expect(subscriptions).toEqual([{ path: path.join(directory, ".hg", "branch"), type: "file" }])
        }),
      { vcs: "hg", watcher },
    )
  })

  it.live("reconciles config without duplicate subscriptions", () => {
    const entries = { current: [] as Entry[] }
    const subscriptions: Watcher.WatchInput[] = []
    const counts = { active: 0, released: 0 }
    const watcher = Layer.succeed(
      Watcher.Service,
      Watcher.Service.of({
        subscribe: (input) =>
          Effect.sync(() => {
            subscriptions.push(input)
            counts.active++
            return Stream.never.pipe(
              Stream.ensuring(
                Effect.sync(() => {
                  counts.active--
                  counts.released++
                }),
              ),
            )
          }),
      }),
    )
    const config = Layer.succeed(
      Config.Service,
      Config.Service.of({
        entries: () => Effect.sync(() => entries.current),
        changes: () => Stream.never,
      }),
    )
    return Effect.gen(function* () {
      yield* withTmp(
        () =>
          Effect.gen(function* () {
            const policy = yield* LocationWatcherPolicy.Service
            const bus = yield* Bus.Service
            yield* Effect.sync(() => subscriptions.length).pipe(
              Effect.filterOrFail((count) => count === 1),
              Effect.retry(Schedule.spaced("10 millis")),
            )
            expect(counts.active).toBe(1)

            entries.current = [new Document({ type: "document", info: new Info({ watcher: { ignore: [".git"] } }) })]
            yield* ConfigObservers.locationWatcher.effect(
              host({ event: { subscribe: () => bus.subscribe(Event.Updated) } }),
            )
            yield* Effect.sync(() => counts.active).pipe(
              Effect.filterOrFail((count) => count === 0),
              Effect.retry(Schedule.spaced("10 millis")),
            )
            expect(counts.released).toBe(1)

            entries.current = []
            yield* bus.publish(Event.Updated, {})
            yield* Effect.sync(() => subscriptions.length).pipe(
              Effect.filterOrFail((count) => count === 2),
              Effect.retry(Schedule.spaced("10 millis")),
            )
            expect(counts.active).toBe(1)

            yield* policy.reload()
            expect(subscriptions).toHaveLength(2)
          }),
        { vcs: "git", watcher, config },
      )
      expect(counts.active).toBe(0)
      expect(counts.released).toBe(2)
    })
  })

  it.live("uses the policy changed while target discovery was suspended", () =>
    Effect.gen(function* () {
      const fs = yield* FSUtil.Service
      const discovering = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const subscribed = yield* Deferred.make<void>()
      const subscriptions: Watcher.WatchInput[] = []
      let released = 0
      yield* withTmp(
        (directory) =>
          Effect.gen(function* () {
            const policy = yield* LocationWatcherPolicy.Service
            yield* Deferred.await(discovering)
            const update = yield* policy
              .transform((editor) => editor.add([".hg"]))
              .pipe(Effect.forkScoped({ startImmediately: true }))
            expect(policy.current()).toEqual([".hg"])
            yield* Deferred.succeed(release, undefined)
            const registration = yield* Fiber.join(update)
            expect(subscriptions).toEqual([])

            yield* registration.dispose
            yield* Deferred.await(subscribed)
            yield* policy.reload()
            expect(subscriptions).toEqual([{ path: path.join(directory, ".hg", "branch"), type: "file" }])
            expect(released).toBe(0)
          }),
        {
          vcs: "hg",
          replacements: [
            Plugin.node.replace(Layer.mock(Plugin.Service, { awaitActivation: Effect.void })),
            FSUtil.node.replace(
              Layer.succeed(FSUtil.Service, {
                ...fs,
                realPath: (target) =>
                  Deferred.succeed(discovering, undefined).pipe(
                    Effect.andThen(Deferred.await(release)),
                    Effect.andThen(fs.realPath(target)),
                  ),
              }),
            ),
          ],
          watcher: Layer.succeed(
            Watcher.Service,
            Watcher.Service.of({
              subscribe: (input) =>
                Effect.sync(() => subscriptions.push(input)).pipe(
                  Effect.andThen(Deferred.succeed(subscribed, undefined)),
                  Effect.as(Stream.never.pipe(Stream.ensuring(Effect.sync(() => released++)))),
                ),
            }),
          ),
        },
      )
      expect(released).toBe(1)
    }),
  )

  it.live("does not start before configured policy is ready", () => {
    const subscriptions: Watcher.WatchInput[] = []
    const watcher = Layer.succeed(
      Watcher.Service,
      Watcher.Service.of({
        subscribe: (input) => Effect.sync(() => subscriptions.push(input)).pipe(Effect.as(Stream.never)),
      }),
    )
    const plugins = makeLocationNode({
      name: "test/watcher-plugins",
      layer: Layer.effectDiscard(
        Effect.gen(function* () {
          const policy = yield* LocationWatcherPolicy.Service
          yield* policy.transform((editor) => editor.add([".git"]))
        }),
      ),
      deps: [LocationWatcherPolicy.node],
    })
    return withTmp(
      () =>
        Effect.gen(function* () {
          yield* LocationWatcher.Service
          yield* Effect.sleep("50 millis")
          expect(subscriptions).toEqual([])
        }),
      { vcs: "git", watcher, plugins: PluginSupervisor.node.replace(plugins) },
    )
  })
})

function wait(check: (event: WatcherEvent) => boolean) {
  return Effect.gen(function* () {
    const bus = yield* Bus.Service
    const deferred = yield* Deferred.make<WatcherEvent>()
    const fiber = yield* bus.subscribe(FileSystem.Event.Changed).pipe(
      Stream.runForEach((event) => {
        if (!check(event.data)) return Effect.void
        return Deferred.succeed(deferred, event.data).pipe(Effect.asVoid)
      }),
      Effect.forkScoped,
    )
    yield* Effect.yieldNow
    return { deferred, fiber }
  })
}

function maybeNextUpdate<E>(
  check: (event: WatcherEvent) => boolean,
  trigger: Effect.Effect<void, E>,
  timeout: Duration.Input = "5 seconds",
) {
  return Effect.acquireUseRelease(
    wait(check),
    ({ deferred }) => trigger.pipe(Effect.andThen(Deferred.await(deferred)), Effect.timeoutOption(timeout)),
    ({ fiber }) => Fiber.interrupt(fiber),
  )
}

function nextUpdate<E>(check: (event: WatcherEvent) => boolean, trigger: Effect.Effect<void, E>) {
  return Effect.gen(function* () {
    const result = yield* maybeNextUpdate(check, trigger)
    if (Option.isSome(result)) return result.value
    return yield* Effect.fail(new Error("timed out waiting for file watcher update"))
  })
}

describeNative("LocationWatcher", () => {
  it.live("limits file watches to the exact target", () =>
    withTmp((directory) =>
      Effect.gen(function* () {
        const fs = yield* FSUtil.Service
        const watcher = yield* Watcher.Service
        const target = path.join(directory, "opencode.json")
        const sibling = path.join(directory, "other.json")
        const updates = yield* watcher.subscribe({ path: target, type: "file" })
        const update = yield* updates.pipe(
          Stream.take(1),
          Stream.runHead,
          Effect.forkScoped({ startImmediately: true }),
        )
        yield* fs.writeFileString(sibling, "sibling")
        const writes = yield* Effect.suspend(() => fs.writeFileString(target, `target-${Math.random()}`)).pipe(
          Effect.repeat(Schedule.spaced("10 millis")),
          Effect.forkScoped,
        )
        const event = yield* Fiber.join(update).pipe(Effect.ensuring(Fiber.interrupt(writes)))

        expect(event.valueOrUndefined?.path).toBe(target)
      }).pipe(Effect.provide(AppNodeBuilder.build(Watcher.node))),
    ),
  )

  it.live("detects creation of a missing directory target", () =>
    withTmp((directory) =>
      Effect.gen(function* () {
        const fs = yield* FSUtil.Service
        const watcher = yield* Watcher.Service
        const target = path.join(directory, "generated")
        const updates = yield* watcher.subscribe({ path: target, type: "file" })
        const update = yield* updates.pipe(
          Stream.take(1),
          Stream.runHead,
          Effect.forkScoped({ startImmediately: true }),
        )
        const creates = yield* Effect.suspend(() =>
          fs.remove(target, { recursive: true, force: true }).pipe(Effect.andThen(fs.ensureDir(target))),
        ).pipe(Effect.repeat(Schedule.spaced("10 millis")), Effect.forkScoped)
        const event = yield* Fiber.join(update).pipe(Effect.ensuring(Fiber.interrupt(creates)))

        expect(event.valueOrUndefined?.path).toBe(target)
      }).pipe(Effect.provide(AppNodeBuilder.build(Watcher.node))),
    ),
  )

  it.live(
    "publishes .git/HEAD events",
    () =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<string>()
        const watcher = Layer.effect(
          Watcher.Service,
          Effect.gen(function* () {
            const service = yield* Watcher.Service
            return Watcher.Service.of({
              subscribe: (input, onReady) =>
                service.subscribe(
                  input,
                  Deferred.succeed(started, input.path).pipe(Effect.andThen(onReady ?? Effect.void)),
                ),
            })
          }),
        ).pipe(Layer.provide(AppNodeBuilder.build(Watcher.node)))
        return yield* withTmp(
          (directory) =>
            Effect.gen(function* () {
              const fs = yield* FSUtil.Service
              const head = path.join(directory, ".git", "HEAD")
              const branch = `watch-${Math.random().toString(36).slice(2)}`
              // Wait for native acquisition without a probe callback racing the assertion write.
              expect(yield* Deferred.await(started)).toBe(head)
              yield* Effect.promise(() => $`git branch ${branch}`.cwd(directory).quiet())
              expect(
                yield* nextUpdate(
                  (event) => event.file === head,
                  fs.writeFileString(head, `ref: refs/heads/${branch}\n`),
                ),
              ).toEqual({ file: head, event: "change" })
            }),
          { vcs: "git", watcher },
        )
      }),
    15_000,
  )

  const describeSymlink = process.platform !== "win32" ? describe : describe.skip
  describeSymlink("symlinked .git", () => {
    it.live(
      "publishes .git/HEAD events through a symlinked .git directory",
      () =>
        Effect.gen(function* () {
          const started = yield* Deferred.make<string>()
          const watcher = Layer.effect(
            Watcher.Service,
            Effect.gen(function* () {
              const service = yield* Watcher.Service
              return Watcher.Service.of({
                subscribe: (input, onReady) =>
                  service.subscribe(
                    input,
                    Deferred.succeed(started, input.path).pipe(Effect.andThen(onReady ?? Effect.void)),
                  ),
              })
            }),
          ).pipe(Layer.provide(AppNodeBuilder.build(Watcher.node)))
          return yield* withTmp(
            (directory) =>
              Effect.gen(function* () {
                const afs = yield* FSUtil.Service
                const actual = path.join(directory, "..", `actual_${path.basename(directory)}`)
                yield* Effect.addFinalizer(() => Effect.promise(() => fs.rm(actual, { recursive: true, force: true })))
                const head = path.join(directory, ".git", "HEAD")
                // The watch is acquired on the real path even when the write uses the symlink.
                expect(yield* Deferred.await(started)).toBe(path.join(actual, "HEAD"))
                const branch = `watch-${Math.random().toString(36).slice(2)}`
                yield* Effect.promise(() => $`git branch ${branch}`.cwd(directory).quiet())
                expect(
                  yield* nextUpdate(
                    (event) => event.file === path.join(actual, "HEAD"),
                    afs.writeFileString(head, `ref: refs/heads/${branch}\n`),
                  ),
                ).toEqual({ file: path.join(actual, "HEAD"), event: "change" })
              }),
            {
              vcs: "git",
              watcher,
              init: async (directory) => {
                const actual = path.join(directory, "..", `actual_${path.basename(directory)}`)
                await fs.rename(path.join(directory, ".git"), actual)
                await fs.symlink(actual, path.join(directory, ".git"))
              },
            },
          )
        }),
      15_000,
    )
  })

  it.live("publishes .hg/branch events", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<string>()
      const watcher = Layer.effect(
        Watcher.Service,
        Effect.gen(function* () {
          const service = yield* Watcher.Service
          return Watcher.Service.of({
            subscribe: (input, onReady) =>
              service.subscribe(
                input,
                Deferred.succeed(started, input.path).pipe(Effect.andThen(onReady ?? Effect.void)),
              ),
          })
        }),
      ).pipe(Layer.provide(AppNodeBuilder.build(Watcher.node)))
      return yield* withTmp(
        (directory) =>
          Effect.gen(function* () {
            const fs = yield* FSUtil.Service
            const branch = path.join(directory, ".hg", "branch")
            // Use the actual acquisition barrier, not a probe write whose event
            // callback can race the next write in Bun's filesystem watcher.
            expect(yield* Deferred.await(started)).toBe(branch)
            expect(
              yield* nextUpdate((event) => event.file === branch, fs.writeFileString(branch, "feature\n")),
            ).toMatchObject({ file: branch })
          }),
        { vcs: "hg", watcher },
      )
    }),
  )
})
