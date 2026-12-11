export * as Watcher from "./watcher.js"

// @ts-ignore
import { createWrapper } from "@parcel/watcher/wrapper.js"
import type ParcelWatcher from "@parcel/watcher"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { FSUtil } from "@opencode/util/fs-util"
import { isRecord } from "@opencode/util/record"
import { Context, Effect, FiberHandle, FiberSet, Latch, Layer, PubSub, RcMap, Result, Stream } from "effect"
import { lazy } from "../util/lazy.js"
import { watch } from "node:fs"
import { realpath, stat } from "node:fs/promises"
import path from "path"
import loadBinding from "./watcher-binding.js"

const SUBSCRIBE_TIMEOUT_MS = 10_000
const ROOT_CHECK_INTERVAL_MS = 1_000

const watcher = lazy((): typeof ParcelWatcher | undefined => {
  try {
    return createWrapper(loadBinding()) as typeof ParcelWatcher
  } catch {
    return
  }
})

function getBackend() {
  if (process.platform === "win32") return "windows"
  if (process.platform === "darwin") return "fs-events"
  if (process.platform === "linux") return "inotify"
}

export const hasNativeBinding = () => !!watcher()
export type Update = ParcelWatcher.Event

const rootChanges = new WeakSet<Update>()
/** Synthetic root changes use the same event shape as native updates. */
export const isRootChange = (update: Update) => rootChanges.has(update)

export type WatchInput =
  | { readonly path: string; readonly type: "file" }
  | { readonly path: string; readonly type: "entries"; readonly names: readonly string[] }
  | { readonly path: string; readonly type: "directory"; readonly ignore?: readonly string[] }

type Subscription = {
  readonly unsubscribe: () => Promise<void>
  /** Backend name for logging, e.g. "node" or "fs-events". */
  readonly backend?: string
}

type Target = {
  readonly target: string
  readonly ignore: readonly string[]
} & (
  | { readonly type: "entries"; readonly names: readonly string[] }
  | { readonly type: "file" | "directory"; readonly names?: readonly string[] }
)

export interface NativeInterface {
  /** Directory identity; omitted by in-memory backends without filesystem roots. */
  readonly statRoot?: (root: string) => Effect.Effect<string | undefined, unknown>
  readonly subscribe: (
    input: Target & { readonly publish: (update: Update) => void },
  ) => Effect.Effect<Subscription | undefined, unknown>
}

/** Uses fs.watch for immediate entries and Parcel for recursive directories. */
export class Native extends Context.Service<Native, NativeInterface>()("@opencode/Watcher/Native") {}

export interface Interface {
  /** onReady runs after native acquisition and listener registration, when the stream is consumed. */
  readonly subscribe: (input: WatchInput, onReady?: Effect.Effect<void>) => Effect.Effect<Stream.Stream<Update>>
}

export interface Options {
  readonly enabled?: boolean
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Watcher") {}

interface TestInterface extends Interface {
  /** Delivers one update to every active watch whose target covers `update.path`. */
  readonly emit: (update: Update) => Effect.Effect<void>
  /** Returns every subscribe call observed so far, in order. */
  readonly subscriptions: () => Effect.Effect<readonly WatchInput[]>
}

export class Test extends Context.Service<Test, TestInterface>()("@opencode/Watcher/Test") {}

export const layer = (options?: Options) =>
  Layer.effect(
    Service,
    Effect.gen(function* () {
      if (options?.enabled === false) {
        return Service.of({ subscribe: () => Effect.succeed(Stream.empty) })
      }
      const native = yield* Native
      const active = yield* Latch.make()
      const roots = new Map<
        string,
        { entries: Set<(identity: string | undefined) => Effect.Effect<void>>; failed: boolean }
      >()
      const statRoot = native.statRoot ?? (() => Effect.succeed("in-memory"))

      // Keys compare structurally (effect Equal), so equivalent watches share one entry.
      const watchers = yield* RcMap.make({
        lookup: (key: Target) =>
          Effect.gen(function* () {
            const pubsub = yield* Effect.acquireRelease(PubSub.unbounded<Update>(), (pubsub) => PubSub.shutdown(pubsub))
            const root = key.type === "file" ? path.dirname(key.target) : key.target
            const initial = yield* Effect.result(statRoot(root))
            if (Result.isFailure(initial) || initial.success === undefined) {
              if (Result.isFailure(initial))
                yield* Effect.logError("failed to stat watch root", { root, error: initial.failure })
              yield* PubSub.shutdown(pubsub)
              return pubsub
            }
            const state: { subscription?: Subscription; generation: number; ready: boolean; failed: boolean } = {
              generation: 0,
              ready: false,
              failed: false,
            }
            const close = (subscription: Subscription | undefined) =>
              subscription
                ? Effect.tryPromise(() => subscription.unsubscribe()).pipe(
                    Effect.catch((error) => Effect.logDebug("failed to stop watcher", { root, error })),
                    Effect.andThen(Effect.logInfo("watcher stopped", { path: key.target, type: key.type })),
                  )
                : Effect.void
            const detach = Effect.suspend(() => {
              state.generation++
              state.ready = false
              const previous = state.subscription
              state.subscription = undefined
              return close(previous)
            }).pipe(Effect.uninterruptible)
            yield* Effect.addFinalizer(() => detach)
            const rebinding = yield* FiberHandle.make<void, never>()
            const attach = Effect.uninterruptibleMask((restore) => {
              const generation = state.generation
              return restore(
                native.subscribe({
                  ...key,
                  publish: (update) => {
                    if (state.generation === generation && state.ready) PubSub.publishUnsafe(pubsub, update)
                  },
                }),
              ).pipe(
                Effect.flatMap((subscription) => {
                  if (state.generation !== generation) return close(subscription).pipe(Effect.as(undefined))
                  state.subscription = subscription
                  return subscription
                    ? Effect.logInfo("watcher started", {
                        path: key.target,
                        type: key.type,
                        backend: subscription.backend,
                        ignores: key.ignore.length,
                      }).pipe(Effect.as(subscription))
                    : Effect.undefined
                }),
              )
            })
            const publish = (type: "update" | "delete") =>
              Effect.sync(() => {
                const paths = key.type === "entries" ? key.names.map((name) => path.join(root, name)) : [key.target]
                for (const path of paths) {
                  const update = { type, path }
                  rootChanges.add(update)
                  PubSub.publishUnsafe(pubsub, update)
                }
              })
            const attached = yield* Effect.result(attach)
            if (Result.isFailure(attached) || !attached.success) {
              if (Result.isFailure(attached) && !missing(attached.failure)) {
                yield* Effect.logError("failed to watch directory", { root, error: attached.failure })
              }
              yield* PubSub.shutdown(pubsub)
              return pubsub
            }
            state.ready = true
            let current: string | undefined = initial.success
            let absent = false
            const refresh = (identity: string | undefined) =>
              Effect.suspend(() => {
                if ((state.subscription && identity === current) || (absent && identity === undefined))
                  return Effect.void
                return FiberHandle.run(
                  rebinding,
                  Effect.gen(function* () {
                    yield* detach
                    current = undefined
                    if (identity === undefined) {
                      if (!absent) yield* publish("delete")
                      absent = true
                      state.failed = false
                      return
                    }
                    const subscription = yield* attach
                    if (!subscription) return
                    // Do not announce a handle if the path changed again during acquisition.
                    if ((yield* statRoot(root)) !== identity) {
                      yield* detach
                      return
                    }
                    current = identity
                    absent = false
                    state.failed = false
                    state.ready = true
                    yield* publish("update")
                  }).pipe(
                    Effect.catch((error) =>
                      Effect.gen(function* () {
                        yield* detach
                        if (state.failed || missing(error)) return
                        state.failed = true
                        yield* Effect.logWarning("failed to rebind watcher", { root, error })
                      }),
                    ),
                  ),
                  { onlyIfMissing: true, startImmediately: true },
                ).pipe(Effect.asVoid)
              })
            const group = roots.get(root) ?? { entries: new Set<typeof refresh>(), failed: false }
            yield* Effect.acquireRelease(
              Effect.sync(() => {
                group.entries.add(refresh)
                roots.set(root, group)
                active.openUnsafe()
              }),
              () =>
                Effect.sync(() => {
                  group.entries.delete(refresh)
                  if (group.entries.size === 0) roots.delete(root)
                  if (roots.size === 0) active.closeUnsafe()
                }),
            )
            return pubsub
          }),
      })
      if (native.statRoot) {
        yield* Effect.gen(function* () {
          while (true) {
            yield* active.await
            yield* Effect.sleep(ROOT_CHECK_INTERVAL_MS)
            yield* Effect.forEach(
              Array.from(roots),
              ([root, group]) =>
                Effect.gen(function* () {
                  if (group.entries.size === 0) return
                  const identity = yield* Effect.result(statRoot(root))
                  if (Result.isFailure(identity)) {
                    if (!group.failed)
                      yield* Effect.logWarning("failed to stat watch root", { root, error: identity.failure })
                    group.failed = true
                    return
                  }
                  group.failed = false
                  yield* Effect.forEach(group.entries, (refresh) => refresh(identity.success), { discard: true })
                }),
              { concurrency: 4, discard: true },
            )
          }
        }).pipe(Effect.forkScoped({ startImmediately: true }))
      }

      const subscribe = Effect.fnUntraced(function* (input: WatchInput, onReady: Effect.Effect<void> = Effect.void) {
        const target = path.resolve(input.path)
        const ignore = [...new Set(input.type === "directory" ? (input.ignore ?? []) : [])].toSorted()
        const names = [...new Set(input.type === "entries" ? input.names : [])].toSorted()
        yield* Effect.logInfo("watcher subscribe", {
          path: target,
          type: input.type,
          ignores: ignore.length,
        })
        return Stream.unwrap(
          Effect.gen(function* () {
            const pubsub = yield* RcMap.get(watchers, { type: input.type, target, ignore, names })
            const subscription = yield* PubSub.subscribe(pubsub)
            if (yield* PubSub.isShutdown(pubsub)) return Stream.empty
            yield* onReady
            return Stream.fromSubscription(subscription)
          }),
        )
      })

      return Service.of({ subscribe })
    }),
  )

/** Real subscription lifecycle with in-memory, path-filtered event delivery. */
export const testLayer = Layer.effectContext(
  Effect.gen(function* () {
    const subscriptions: WatchInput[] = []
    const active = new Map<(update: Update) => void, (path: string) => boolean>()
    const native = Native.of({
      subscribe: (input) =>
        Effect.sync(() => {
          subscriptions.push(
            input.type === "file"
              ? { path: input.target, type: "file" }
              : input.type === "entries"
                ? { path: input.target, type: "entries", names: input.names }
                : input.ignore.length > 0
                  ? { path: input.target, type: "directory", ignore: input.ignore }
                  : { path: input.target, type: "directory" },
          )
          // Ignore entries resolve against the target like the parcel wrapper's
          // literal paths. Glob entries resolve to paths nothing lives under, so
          // they are inert here rather than compiled the way parcel compiles them.
          const ignored = input.ignore.map((entry) => path.resolve(input.target, entry))
          active.set(input.publish, (target) => {
            if (input.type === "file") return target === input.target
            if (input.type === "entries")
              return path.dirname(target) === input.target && input.names.includes(path.basename(target))
            return FSUtil.contains(input.target, target) && !ignored.some((entry) => FSUtil.contains(entry, target))
          })
          return {
            unsubscribe: () => {
              active.delete(input.publish)
              return Promise.resolve()
            },
          }
        }),
    })
    const context = yield* Layer.build(layer().pipe(Layer.provide(Layer.succeed(Native, native))))
    const test = Test.of({
      subscribe: Context.get(context, Service).subscribe,
      emit: (update) =>
        Effect.sync(() => {
          const target = path.resolve(update.path)
          active.forEach((matches, publish) => {
            if (matches(target)) publish(update)
          })
        }),
      subscriptions: () => Effect.sync(() => [...subscriptions]),
    })
    return Context.empty().pipe(Context.add(Service, test), Context.add(Test, test))
  }),
)

export const nativeLayer = Layer.effect(
  Native,
  Effect.gen(function* () {
    // Native callbacks log through the layer's context, and their fibers end with it.
    const runFork = yield* FiberSet.makeRuntime()
    const subscribeDirectory = parcelSubscriptions(runFork)
    return Native.of({
      statRoot: (root) =>
        Effect.tryPromise({ try: () => directoryIdentity(root), catch: (error) => error }).pipe(
          Effect.catchIf(missing, () => Effect.undefined),
        ),
      subscribe: (input) => {
        if (input.type === "file" || input.type === "entries") {
          const directory = input.type === "file" ? path.dirname(input.target) : input.target
          const names = new Set(input.type === "file" ? [path.basename(input.target)] : input.names)
          return Effect.try({
            try: () =>
              watch(directory, { recursive: false }, (_event, file) => {
                if (file && !names.has(file)) return
                for (const name of file ? [file] : names) {
                  input.publish({ path: path.join(directory, name), type: "update" })
                }
              }),
            catch: (error) => error,
          }).pipe(
            Effect.map((subscription): Subscription => {
              subscription.on("error", (error: unknown) =>
                runFork(Effect.logError("watcher callback failed", { path: directory, error })),
              )
              return { unsubscribe: () => Promise.resolve(subscription.close()), backend: "node" }
            }),
            Effect.catchIf(missing, () => Effect.undefined),
          )
        }
        return Effect.tryPromise({ try: () => realpath(input.target), catch: (error) => error }).pipe(
          Effect.flatMap((directory) =>
            subscribeDirectory(directory, input.ignore, (update) => {
              input.publish(
                directory === input.target
                  ? update
                  : { ...update, path: path.join(input.target, path.relative(directory, update.path)) },
              )
            }),
          ),
        )
      },
    })
  }),
)

const nativeNode = makeGlobalNode({ service: Native, layer: nativeLayer, deps: [] })

export function configured(options?: Options) {
  return makeGlobalNode({ service: Service, layer: layer(options), deps: [nativeNode] })
}

export const node = configured()

function missing(error: unknown) {
  return isRecord(error) && (error.code === "ENOENT" || error.code === "ENOTDIR")
}

async function directoryIdentity(root: string) {
  const info = await stat(root, { bigint: true })
  if (!info.isDirectory()) return
  // Linux reports stable creation time when available and can reuse inodes immediately.
  return `${info.dev}:${info.ino}${process.platform === "linux" ? `:${info.birthtimeNs}` : ""}`
}

function parcelSubscriptions(runFork: (effect: Effect.Effect<void>) => unknown) {
  type Group = {
    pending: Promise<unknown>
    identity?: string
    leases: number
    handles: Set<() => Promise<void>>
  }
  const groups = new Map<string, Group>()

  return (directory: string, ignore: readonly string[], publish: (update: Update) => void) =>
    Effect.suspend(() => {
      const native = watcher()
      const backend = getBackend()
      if (!native || !backend) {
        return Effect.logError("watcher backend not supported", { directory, platform: process.platform }).pipe(
          Effect.as(undefined),
        )
      }
      const group = groups.get(directory) ?? {
        pending: Promise.resolve(),
        leases: 0,
        handles: new Set<() => Promise<void>>(),
      }
      groups.set(directory, group)
      group.leases++
      const release = () => {
        if (--group.leases === 0) groups.delete(directory)
      }
      const pending = group.pending
        .catch(() => {})
        .then(async () => {
          const identity = await directoryIdentity(directory)
          if (!identity) {
            release()
            return
          }
          // Multiple logical spellings (such as symlinks) or equivalent ignore options
          // can share Parcel's cache. Retire every callback before reusing its path.
          if (identity !== group.identity) {
            await Promise.allSettled(Array.from(group.handles, (close) => close()))
            group.identity = identity
          }
          let closing: Promise<void> | undefined
          const handle = await native.subscribe(
            directory,
            (error, updates) => {
              if (error) runFork(Effect.logError("watcher callback failed", { error }))
              if (!closing) for (const update of updates) publish(update)
            },
            { ignore: [...ignore], backend },
          )
          const close = () =>
            (closing ??= handle.unsubscribe().finally(() => {
              group.handles.delete(close)
              release()
            }))
          group.handles.add(close)
          return { unsubscribe: close, backend }
        })
        .catch((error: unknown) => {
          release()
          throw error
        })
      group.pending = pending
      return Effect.tryPromise({ try: () => pending, catch: (error) => error }).pipe(
        // Interruption (including timeout) abandons the promise, not the native acquisition.
        Effect.onInterrupt(() =>
          Effect.sync(() => {
            pending.then((subscription) => subscription?.unsubscribe()).catch(() => {})
          }),
        ),
        Effect.timeout(SUBSCRIBE_TIMEOUT_MS),
      )
    })
}
