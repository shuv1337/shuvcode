export * as SessionScratch from "./scratch.js"

import type { SessionID } from "@opencode/schema/session-id"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { Hash } from "@opencode/util/hash"
import { DateTime, Duration, Effect, Layer, Option, Scope } from "effect"
import type { PlatformError } from "effect/PlatformError"
import type { File } from "effect/FileSystem"
import path from "path"
import { Database } from "../database/database.js"
import { EnvironmentHost } from "../environment/host.js"
import { FileRetention } from "../file-retention.js"
import { Job } from "../job.js"
import { SessionStore } from "./store.js"

const RETENTION = Duration.hours(24)
// The keep-list belongs to one database, including when servers override their channel's default path.
export const root = (tmp: string, storageKey: string) => path.join(tmp, "sessions", `db-${Hash.sha256(storageKey)}`)
const directoryName = (sessionID: SessionID) => Hash.sha256(sessionID)

export const prepare = Effect.fn("SessionScratch.prepare")(function* (
  fs: FSUtil.Interface,
  root: string,
  sessionID: SessionID,
) {
  const directory = path.join(root, directoryName(sessionID))
  // The OS temp cleaner can remove the shared temp root while a server keeps running.
  const sessions = path.dirname(root)
  yield* fs.ensureDir(path.dirname(sessions))
  if (!(yield* ensurePrivateDirectory(fs, sessions))) return
  if (!(yield* ensurePrivateDirectory(fs, root))) return
  if (!(yield* ensurePrivateDirectory(fs, directory))) return
  const now = yield* DateTime.nowAsDate
  // Reopening the scratch directory counts as activity even if the session only reads old files.
  yield* fs.utimes(directory, now, now)
  return directory
})

const ensurePrivateDirectory = Effect.fnUntraced(function* (fs: FSUtil.Interface, directory: string) {
  yield* fs.makeDirectory(directory, { mode: 0o700 }).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "AlreadyExists",
      () => Effect.void,
    ),
  )
  const info = yield* fs.lstat(directory)
  if (info.type !== "Directory") return false
  if (process.platform !== "win32" && (info.mode & 0o777) !== 0o700) yield* fs.chmod(directory, 0o700)
  return true
})

const old = (info: File.Info, cutoff: number) => Option.exists(info.mtime, (mtime) => mtime.getTime() < cutoff)

const treeIsOld = Effect.fnUntraced(function* (
  fs: FSUtil.Interface,
  file: string,
  cutoff: number,
  info: File.Info,
): Effect.fn.Return<boolean, PlatformError> {
  if (!old(info, cutoff)) return false
  if (info.type !== "Directory") return true
  for (const entry of yield* fs.readDirectory(file)) {
    const child = path.join(file, entry)
    if (!(yield* treeIsOld(fs, child, cutoff, yield* fs.lstat(child)))) return false
  }
  return true
})

const logCleanup = (directory: string, error: PlatformError) =>
  error.reason._tag === "NotFound"
    ? Effect.void
    : Effect.logWarning("failed to clean session scratch directory", { directory, error })

export const sweep = Effect.fn("SessionScratch.sweep")(function* (
  fs: FSUtil.Interface,
  root: string,
  active: Effect.Effect<Iterable<SessionID>>,
) {
  yield* Effect.gen(function* () {
    if ((yield* fs.lstat(path.dirname(root))).type !== "Directory") return
    if ((yield* fs.lstat(root)).type !== "Directory") return
    // Non-hex entries inside the database's sessions directory are never swept.
    const entries = (yield* fs.readDirectoryEntries(root)).filter(
      (entry) => entry.type === "Directory" && /^[0-9a-f]{64}$/.test(entry.name),
    )
    if (entries.length === 0) return
    const keep = new Set(Array.from(yield* active, directoryName))
    const cutoff = yield* FileRetention.cutoff(RETENTION)
    yield* Effect.forEach(
      entries,
      (entry) => {
        const directory = path.join(root, entry.name)
        return Effect.gen(function* () {
          if (keep.has(entry.name)) return
          const info = yield* fs.lstat(directory)
          if (info.type !== "Directory" || !(yield* treeIsOld(fs, directory, cutoff, info))) return
          // A session that reopened its scratch directory during the walk renewed its mtime.
          const current = yield* fs.lstat(directory)
          if (current.type !== "Directory" || !old(current, cutoff)) return
          yield* fs.remove(directory, { recursive: true, force: true })
        }).pipe(Effect.catch((error) => logCleanup(directory, error)))
      },
      { concurrency: 4, discard: true },
    )
  }).pipe(Effect.catch((error) => logCleanup(root, error)))
})

export const remove = Effect.fn("SessionScratch.remove")(function* (
  fs: FSUtil.Interface,
  root: string,
  sessionID: SessionID,
) {
  const directory = path.join(root, directoryName(sessionID))
  yield* Effect.gen(function* () {
    if ((yield* fs.lstat(path.dirname(root))).type !== "Directory") return
    if ((yield* fs.lstat(root)).type !== "Directory") return
    if ((yield* fs.lstat(directory)).type !== "Directory") return
    yield* fs.remove(directory, { recursive: true, force: true })
  }).pipe(Effect.catch((error) => logCleanup(directory, error)))
})

export const node = makeGlobalNode({
  name: "session-scratch-cleanup",
  layer: Layer.effectDiscard(
    Effect.gen(function* () {
      const host = yield* EnvironmentHost.Service
      if (!host.available) return
      const fs = yield* FSUtil.Service
      const global = yield* Global.Service
      const database = yield* Database.Service
      if (database.storageKey === undefined) return
      const directory = root(global.tmp, database.storageKey)
      if (database.ephemeralScope) {
        // Jobs and the sweep depend on the database and stop before its scope closes.
        yield* Scope.addFinalizer(
          database.ephemeralScope,
          Effect.gen(function* () {
            if ((yield* fs.lstat(path.dirname(directory))).type !== "Directory") return
            if ((yield* fs.lstat(directory)).type !== "Directory") return
            yield* fs.remove(directory, { recursive: true, force: true })
          }).pipe(Effect.catch((error) => logCleanup(directory, error))),
        )
      }
      const store = yield* SessionStore.Service
      const jobs = yield* Job.Service
      const active = Effect.gen(function* () {
        const claimed = yield* store.listSuspended()
        const background = yield* jobs.backgroundJobs
        return [
          ...claimed,
          ...background.flatMap((job) => {
            if (job.status !== "running") return []
            return job.kind === "subagent" ? [job.sessionID, job.childSessionID] : [job.sessionID]
          }),
        ]
      })
      yield* FileRetention.hourly(
        sweep(fs, directory, active).pipe(
          Effect.catchDefect((defect) => Effect.logWarning("failed to sweep session scratch directories", { defect })),
        ),
      )
    }),
  ),
  deps: [EnvironmentHost.node, FSUtil.node, Global.node, Database.node, SessionStore.node, Job.node],
})
