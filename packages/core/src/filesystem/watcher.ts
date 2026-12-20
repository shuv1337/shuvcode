export * as Watcher from "./watcher.js"

// @ts-ignore
import { createWrapper } from "@parcel/watcher/wrapper.js"
import type ParcelWatcher from "@parcel/watcher"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { FSUtil } from "@opencode/util/fs-util"
import { isRecord } from "@opencode/util/record"
import { Context, Effect, Fiber, FiberHandle, FiberSet, Latch, Layer, PubSub, RcMap, Result, Stream } from "effect"
import { lazy } from "../util/lazy.js"
import { type BigIntStats, statSync, watch } from "node:fs"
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

/** Stable filesystem identity for a directory root, or undefined when it is missing or not a directory. */
export const directoryIdentity = (target: string): Effect.Effect<string | undefined> =>
  Effect.sync(() => {
    try {
      return identity(statSync(target, { bigint: true }))
    } catch {
      return undefined
    }
  })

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
  /** Parcel may retire this handle when a different logical watch binds the same real path. */
  readonly closed?: boolean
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
    input: Target & {
      readonly publish: (update: Update) => void
      /** Registers cleanup that settles after an interrupted or timed-out native subscribe finishes closing. */
      readonly onPendingCleanup?: (cleanup: Promise<void>) => void
    },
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
      type Refresh = (identity: string | undefined, wait?: boolean) => Effect.Effect<void>
      const roots = new Map<string, { entries: Set<Refresh>; failed: boolean }>()
      // In-memory backends have no root polling; real roots still get identity checks when subscribed.
      const statRoot =
        native.statRoot ??
        ((root: string) => directoryIdentity(root).pipe(Effect.map((identity) => identity ?? "in-memory")))
      // A native directory handle can finish closing after its holder has gone: an interrupted subscribe, or
      // the last release of a watch. Hold its root until then so the next subscribe on that path does not
      // attach to a Parcel handle that is still closing.
      const barriers = new Map<string, Promise<void>>()
      const holdRoot = (root: string, cleanup: Promise<void>) => {
        const barrier = Promise.all([barriers.get(root), cleanup]).then(() => {
          if (barriers.get(root) === barrier) barriers.delete(root)
        })
        barriers.set(root, barrier)
      }
      // Another waiter can take the root as soon as a barrier clears, so check again after each one.
      const awaitRoot = (root: string): Effect.Effect<void> =>
        Effect.suspend(() => {
          const barrier = barriers.get(root)
          return barrier ? Effect.promise(() => barrier).pipe(Effect.andThen(awaitRoot(root))) : Effect.void
        })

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
                ? Effect.tryPromise(() => {
                    const closing = subscription.unsubscribe()
                    // The RcMap drops an idle key before this finishes, so a new subscribe on the same
                    // directory would otherwise overlap the native unsubscribe.
                    if (key.type === "directory")
                      holdRoot(
                        root,
                        closing.catch(() => {}),
                      )
                    return closing
                  }).pipe(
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
              const barrier = key.type === "directory"
              return restore(
                (barrier ? awaitRoot(root) : Effect.void).pipe(
                  Effect.andThen(
                    Effect.suspend(() => {
                      // Hold the root until this subscribe settles, or until its pending cleanup does.
                      const settled = Promise.withResolvers<void>()
                      let cleanup: Promise<void> | undefined
                      if (barrier) holdRoot(root, settled.promise)
                      const subscribing = native
                        .subscribe({
                          ...key,
                          publish: (update) => {
                            if (state.generation === generation && state.ready) PubSub.publishUnsafe(pubsub, update)
                          },
                          onPendingCleanup: (pending) => {
                            cleanup = pending
                          },
                        })
                        .pipe(
                          Effect.onExit(() =>
                            Effect.sync(() => {
                              if (cleanup) void cleanup.then(settled.resolve, settled.resolve)
                              else settled.resolve()
                            }),
                          ),
                        )
                      // Start the native subscribe before this fiber can be interrupted, so an interrupt
                      // always reaches the pending subscribe and lets it register its cleanup.
                      return Effect.forkChild(subscribing, { startImmediately: true }).pipe(
                        Effect.flatMap((fiber) =>
                          Fiber.join(fiber).pipe(Effect.onInterrupt(() => Fiber.interrupt(fiber))),
                        ),
                      )
                    }),
                  ),
                ),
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
            let identity = initial.success
            let attached = yield* Effect.result(attach)
            if (Result.isSuccess(attached) && attached.success) {
              // The root may have been replaced while the native subscribe was pending.
              const after = yield* Effect.result(statRoot(root))
              if (Result.isSuccess(after) && after.success !== identity) {
                yield* detach
                if (after.success === undefined) {
                  yield* PubSub.shutdown(pubsub)
                  return pubsub
                }
                identity = after.success
                attached = yield* Effect.result(attach)
              }
            }
            if (Result.isFailure(attached) || !attached.success) {
              if (Result.isFailure(attached) && !missing(attached.failure)) {
                yield* Effect.logError("failed to watch directory", { root, error: attached.failure })
              }
              yield* PubSub.shutdown(pubsub)
              return pubsub
            }
            state.ready = true
            let current: string | undefined = identity
            let absent = false
            const refresh = (identity: string | undefined, wait = false): Effect.Effect<void> =>
              Effect.suspend(() => {
                if (!group.entries.has(refresh)) return Effect.void
                if (
                  (state.subscription && !state.subscription.closed && identity === current) ||
                  (absent && identity === undefined)
                )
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
                    if ((yield* statRoot(root)) !== identity || subscription.closed) {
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
                ).pipe(Effect.andThen(wait ? FiberHandle.awaitEmpty(rebinding) : Effect.void))
              })
            const group = roots.get(root) ?? { entries: new Set<Refresh>(), failed: false }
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
                }).pipe(Effect.catchCause((cause) => Effect.logWarning("watch root check failed", { root, cause }))),
              { concurrency: 4, discard: true },
            )
          }
        }).pipe(Effect.forkScoped({ startImmediately: true }))
      }

      const subscribe = Effect.fnUntraced(function* (input: WatchInput, onReady: Effect.Effect<void> = Effect.void) {
        const target = path.resolve(input.path)
        const ignore = [...new Set(input.type === "directory" ? (input.ignore ?? []) : [])].toSorted()
        const names = [...new Set(input.type === "entries" ? input.names : [])].toSorted()
        yield* Effect.logDebug("watcher subscribe", {
          path: target,
          type: input.type,
          ignores: ignore.length,
        })
        return Stream.unwrap(
          Effect.gen(function* () {
            // A directory replaced since its watch was acquired is rebound before this caller joins it.
            const group = input.type === "directory" ? roots.get(target) : undefined
            if (group && group.entries.size > 0) {
              const identity = yield* Effect.result(statRoot(target))
              if (Result.isSuccess(identity))
                yield* Effect.forEach(Array.from(group.entries), (refresh) => refresh(identity.success, true), {
                  discard: true,
                })
            }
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
        Effect.tryPromise({ try: () => statIdentity(root), catch: (error) => error }).pipe(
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
            subscribeDirectory(
              directory,
              input.ignore,
              (update) => {
                input.publish(
                  directory === input.target
                    ? update
                    : { ...update, path: path.join(input.target, path.relative(directory, update.path)) },
                )
              },
              input.onPendingCleanup,
            ),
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

async function statIdentity(root: string) {
  return identity(await stat(root, { bigint: true }))
}

function identity(info: BigIntStats) {
  if (!info.isDirectory()) return
  // Linux reports stable creation time when available and can reuse inodes immediately.
  return `${info.dev}:${info.ino}${process.platform === "linux" ? `:${info.birthtimeNs}` : ""}`
}

function parcelSubscriptions(runFork: (effect: Effect.Effect<void>) => unknown) {
  type Group = {
    pending: Promise<void>
    identity?: string
    leases: number
    handles: Set<() => Promise<void>>
  }
  const groups = new Map<string, Group>()

  return (
    directory: string,
    ignore: readonly string[],
    publish: (update: Update) => void,
    onPendingCleanup?: (cleanup: Promise<void>) => void,
  ) =>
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
      let released = false
      const release = () => {
        if (released) return
        released = true
        if (--group.leases === 0) groups.delete(directory)
      }
      const predecessor = group.pending
      const finished = Promise.withResolvers<void>()
      // Serialize live attempts, but release the queue slot on timeout even if
      // Parcel's native promise never settles.
      group.pending = predecessor.then(() => finished.promise)
      let cancelled = false
      let stop: (() => Promise<void>) | undefined
      const pending = predecessor
        .then(async () => {
          if (cancelled) return
          const identity = await statIdentity(directory)
          if (cancelled || !identity) return
          // Multiple logical spellings (such as symlinks) or equivalent ignore options
          // can share Parcel's cache. Retire every callback before reusing its path.
          if (identity !== group.identity) {
            await Promise.allSettled(Array.from(group.handles, (close) => close()))
            if (cancelled) return
            group.identity = identity
          }
          let closing: Promise<void> | undefined
          const options: ParcelWatcher.Options = { ignore: [...ignore], backend }
          const callback: ParcelWatcher.SubscribeCallback = (error, updates) => {
            if (closing) return
            if (error) runFork(Effect.logError("watcher callback failed", { error }))
            for (const update of updates) publish(update)
          }
          const close = () =>
            (closing ??= native.unsubscribe(directory, callback, options).finally(() => {
              group.handles.delete(close)
              release()
            }))
          stop = close
          await native.subscribe(directory, callback, options)
          if (cancelled) return
          group.handles.add(close)
          return {
            unsubscribe: close,
            get closed() {
              return closing !== undefined
            },
            backend,
          }
        })
        .then(
          (subscription) => {
            if (!subscription) release()
            return subscription
          },
          (error: unknown) => {
            release()
            throw error
          },
        )
      return Effect.tryPromise({ try: () => pending, catch: (error) => error }).pipe(
        Effect.onInterrupt(() =>
          Effect.sync(() => {
            cancelled = true
            // Parcel registers the callback before its native promise settles.
            // Retire it before the next attempt can reuse the native cache.
            const cleanup = stop ? stop() : pending.then(() => stop?.())
            onPendingCleanup?.(cleanup.then(() => {}).catch(() => {}))
            release()
          }),
        ),
        Effect.timeout(SUBSCRIBE_TIMEOUT_MS),
        Effect.ensuring(Effect.sync(() => finished.resolve())),
      )
    })
}
