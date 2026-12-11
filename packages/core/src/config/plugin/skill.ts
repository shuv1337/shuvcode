export * as ConfigSkillPlugin from "./skill.js"

import { define } from "@opencode/plugin/effect/plugin"
import type { Entry } from "@opencode/schema/config"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { REDACTED, redactSkillSource } from "@opencode/util/redact"
import path from "path"
import { isDeepStrictEqual } from "node:util"
import { Effect, FiberMap, PubSub, Semaphore, Stream } from "effect"
import { Config } from "../../config.js"
import { Watcher } from "../../filesystem/watcher.js"
import { Location } from "../../location.js"
import { AbsolutePath } from "../../schema.js"
import { Skill } from "../../skill.js"
import { SkillDiscovery } from "../../skill/discovery.js"
import { SkillFile } from "./skill-file.js"
import { SkillScan } from "./skill-scan.js"

type Source = (
  | (Skill.DirectorySource & { kind: "config-directory" | "configured" })
  | (Skill.UrlSource & { kind: "remote" })
) & { redacted?: boolean }

/**
 * Watches skill sources and coalesces bursts of file events into one serialized rescan.
 * The skill plugin and the `.claude`/`.agents` compatibility plugin each own one pipeline.
 */
const sourceWatches = Effect.fnUntraced(function* () {
  const watcher = yield* Watcher.Service
  const watches = yield* FiberMap.make<string>()
  const changes = yield* PubSub.sliding<string>(1)
  const lock = Semaphore.makeUnsafe(1)
  const key = (type: "file" | "directory", target: string) => `${type}:${path.resolve(target)}`
  const wanted = new Set<string>()

  const watch = Effect.fn("ConfigSkillPlugin.watch")(function* (target: string, type: "file" | "directory") {
    const resolved = path.resolve(target)
    wanted.add(key(type, resolved))
    if (FiberMap.hasUnsafe(watches, key(type, resolved))) return
    const updates = yield* watcher.subscribe(
      type === "directory" ? { path: resolved, type, ignore: SkillScan.ignore } : { path: resolved, type },
    )
    yield* FiberMap.run(
      watches,
      key(type, resolved),
      updates.pipe(Stream.runForEach((update) => PubSub.publish(changes, update.path).pipe(Effect.asVoid))),
      { onlyIfMissing: true, startImmediately: true },
    )
  })

  return {
    watch,
    /** Feeds one change into the rescan pipeline. */
    publish: (file: string) => PubSub.publish(changes, file).pipe(Effect.asVoid),
    /** Keep watches for unchanged sources, including the live holders of parked watches. */
    reconcile: <R>(effect: Effect.Effect<boolean, never, R>) =>
      lock.withPermit(
        Effect.gen(function* () {
          wanted.clear()
          const rescanned = yield* effect
          if (rescanned) {
            for (const [key] of Array.from(watches)) if (!wanted.has(key)) yield* FiberMap.remove(watches, key)
          }
          return rescanned
        }),
      ),
    /**
     * Runs `rescan` once per burst. Subscribing before debouncing keeps updates that arrive
     * while the debounce starts its pull.
     */
    rescan: <R>(rescan: (file: string) => Effect.Effect<void, never, R>) =>
      PubSub.subscribe(changes).pipe(
        Effect.flatMap((updates) =>
          Stream.fromSubscription(updates).pipe(
            Stream.debounce("100 millis"),
            Stream.runForEach(rescan),
            Effect.forkScoped({ startImmediately: true }),
          ),
        ),
      ),
  }
})

export const Plugin = define({
  id: "opencode.config.skill",
  effect: Effect.fn(function* (ctx) {
    const config = yield* Config.Service
    const discovery = yield* SkillDiscovery.Service
    const skills = yield* Skill.Service
    const fs = yield* FSUtil.Service
    const global = yield* Global.Service
    const location = yield* Location.Service
    const loaded = {
      sources: [] as Source[],
      scan: newScan(),
      complete: false,
    }
    const sources = yield* sourceWatches()

    function firstMissing(target: string): Effect.Effect<string | undefined> {
      const parent = path.dirname(target)
      if (parent === target) return Effect.undefined
      return fs.isDir(parent).pipe(Effect.flatMap((exists) => (exists ? Effect.succeed(target) : firstMissing(parent))))
    }

    const watchDirectory: (directory: string) => Effect.Effect<string[]> = Effect.fn(
      "ConfigSkillPlugin.watchDirectory",
    )(function* (directory: string) {
      const target = path.resolve(directory)
      const resolved = yield* fs.realPath(directory).pipe(Effect.orElseSucceed(() => undefined))
      if (resolved) {
        yield* sources.watch(resolved, "directory")
        if (resolved !== target) yield* sources.watch(target, "file")
        return resolved === target ? [target] : [target, resolved]
      }
      const missing = yield* firstMissing(target)
      if (missing) yield* sources.watch(missing, "file")
      if (
        yield* fs.realPath(directory).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        )
      ) {
        return yield* watchDirectory(directory)
      }
      return [target]
    })

    function resolve(entries: Entry[]) {
      const result: Source[] = []
      const add = (source: Source) => {
        if (result.some((item) => Skill.Source.equals(item, source))) return
        result.push(source)
      }
      const directories = entries.flatMap((entry) => (entry.type === "directory" ? [entry.path] : []))
      for (const directory of directories) {
        for (const name of ["skill", "skills"]) {
          add({
            type: "directory",
            path: AbsolutePath.make(path.join(directory, name)),
            kind: "config-directory",
          })
        }
      }
      for (const entry of entries) {
        if (entry.type !== "document") continue
        for (const item of entry.info.skills ?? []) {
          const redacted = redactSkillSource(item) === REDACTED
          if (URL.canParse(item) && /^(https?:)$/.test(new URL(item).protocol)) {
            add({ type: "url", url: item, kind: "remote", redacted })
            continue
          }
          const expanded = item.startsWith("~/") ? path.join(global.home, item.slice(2)) : item
          add({
            type: "directory",
            path: AbsolutePath.make(path.isAbsolute(expanded) ? expanded : path.join(location.directory, expanded)),
            kind: "configured",
            redacted,
          })
        }
      }
      return result
    }

    const load = Effect.fn("ConfigSkillPlugin.load")(function* (source: Source, scan: ReturnType<typeof newScan>) {
      const pulled =
        source.type === "url"
          ? yield* discovery.pull(source.url).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("failed to load skill source", {
                  source: Skill.Source.key(source),
                  cause,
                }).pipe(Effect.as({ directories: [], indexStatus: "failed" as const })),
              ),
            )
          : undefined
      const directories = source.type === "directory" ? [source.path] : (pulled?.directories ?? [])
      if (pulled && directories.length === 0) loaded.complete = false
      const roots = (yield* Effect.forEach(directories, watchDirectory)).flat()
      const scanned = yield* Effect.forEach(directories, (directory) =>
        scanDirectory(
          scan,
          directory,
          Effect.fnUntraced(function* (filepath) {
            const resolved = yield* fs.realPath(filepath).pipe(Effect.orElseSucceed(() => filepath))
            if (!roots.some((root) => FSUtil.contains(root, resolved))) yield* sources.watch(resolved, "file")
          }),
          source.redacted
            ? () => undefined
            : source.type === "url"
              ? (file) => path.relative(path.dirname(directory), file)
              : path.resolve,
        ),
      )
      scan.sources.push({
        type: source.kind,
        roots: source.redacted
          ? [{ path: REDACTED, exists: scanned.some((entry) => entry.root.exists) }]
          : scanned.map((entry) => entry.root),
        ...(pulled ? { indexStatus: pulled.indexStatus } : {}),
      })
      yield* Effect.logDebug("skill source loaded", {
        source: Skill.Source.key(source),
        type: source.type,
        directories,
        skills: scanned.flatMap((entry) => entry.ids),
      })
    })

    const refresh = Effect.fn("ConfigSkillPlugin.refresh")(
      function* (file?: string) {
        // Without a changed file the rescan comes from config. The same sources are already loaded and
        // watched, so skip it unless the last rescan left a remote source unloaded.
        const next = resolve(yield* config.entries())
        if (!file && loaded.complete && isDeepStrictEqual(loaded.sources, next)) return false
        loaded.sources = next
        loaded.complete = true
        const scan = newScan()
        const current = loaded.sources
        for (const source of current) yield* load(source, scan)
        loaded.scan = scan
        if (file) {
          yield* Effect.logInfo("skills rescanned", {
            file,
            sources: current.map(Skill.Source.key),
            skills: Array.from(scan.skills.keys()),
          })
        }
        return true
      },
      (effect, ..._args: [file?: string]) => sources.reconcile(effect),
    )

    // Editor saves arrive as bursts of watcher events; settle before rescanning once.
    yield* sources.rescan((file) => refresh(file).pipe(Effect.andThen(ctx.skill.reload())))
    yield* config.changes().pipe(
      Stream.filter(Watcher.isRootChange),
      Stream.runForEach((update) => sources.publish(update.path)),
      Effect.forkScoped({ startImmediately: true }),
    )
    // Subscribe before the first config read so an update in between still triggers a rescan.
    yield* ctx.event.subscribe({ types: ["config.updated"] }).pipe(
      Stream.runForEach(() =>
        refresh().pipe(Effect.flatMap((rescanned) => (rescanned ? ctx.skill.reload() : Effect.void))),
      ),
      Effect.forkScoped({ startImmediately: true }),
    )
    yield* refresh()
    yield* skills.transform((editor) => publishScan(editor, loaded.scan))
  }),
})

/** Loads `.claude` and `.agents` skills through the same pipeline, filtered to the compatibility roots. */
export const CompatibilityPlugin = define({
  id: "opencode.config.compatibility",
  effect: Effect.fn(function* (ctx) {
    const config = yield* Config.Service
    const fs = yield* FSUtil.Service
    const skills = yield* Skill.Service
    const sources = yield* sourceWatches()
    let scan = newScan()
    const compatibility = () =>
      config.compatibility ? config.compatibility() : Effect.succeed({ claude: [], agents: [] })

    const refresh = Effect.fn("ConfigCompatibilityPlugin.refresh")(
      function* () {
        const roots = yield* compatibility()
        const next = newScan()
        for (const type of ["claude", "agents"] as const) {
          for (const root of roots[type]) {
            const directory = path.join(root, "skills")
            const resolved = yield* fs.realPath(directory).pipe(Effect.orElseSucceed(() => undefined))
            const status = yield* Effect.gen(function* () {
              if (!resolved) return { path: AbsolutePath.make(directory), exists: false }
              yield* sources.watch(resolved, "directory")
              return (yield* scanDirectory(next, resolved)).root
            })
            next.sources.push({ type, roots: [status] })
          }
        }
        scan = next
        return true
      },
      (effect) => sources.reconcile(effect),
    )

    yield* sources.rescan(() => refresh().pipe(Effect.andThen(ctx.skill.reload())))
    yield* config.changes().pipe(
      Stream.filterEffect((update) =>
        Watcher.isRootChange(update)
          ? Effect.succeed(true)
          : Effect.map(compatibility(), (roots) => isCompatibilitySource(roots, update.path)),
      ),
      Stream.runForEach((update) => sources.publish(update.path)),
      Effect.forkScoped({ startImmediately: true }),
    )
    yield* refresh()
    yield* skills.transform((editor) => publishScan(editor, scan))
  }),
})

function newScan() {
  return {
    sources: [] as Skill.Discovery["sources"][number][],
    rejected: [] as Skill.Discovery["rejected"][number][],
    skills: new Map<Skill.ID, { info: Skill.Info; discovered: { path?: string } }>(),
  }
}

const scanDirectory = Effect.fn("ConfigSkillPlugin.scanDirectory")(function* (
  scan: ReturnType<typeof newScan>,
  directory: string,
  watchFile?: (file: string) => Effect.Effect<void>,
  displayPath: (file: string) => string | undefined = path.resolve,
) {
  const fs = yield* FSUtil.Service
  const diagnosticPath = (file: string) => {
    const path = displayPath(file)
    return path === undefined ? {} : { path }
  }
  const reject = (file: AbsolutePath, reason: Skill.Discovery["rejected"][number]["reason"]) =>
    scan.rejected.push({ ...diagnosticPath(file), reason })
  const candidates = yield* SkillScan.scan(directory, reject)
  const ids: Skill.ID[] = []
  for (const filepath of candidates.files) {
    if (watchFile) yield* watchFile(filepath)
    const file = AbsolutePath.make(filepath)
    const content = yield* fs.readFileStringSafe(filepath).pipe(Effect.orElseSucceed(() => undefined))
    if (!content) {
      reject(file, content === "" ? "empty-file" : "unreadable-file")
      continue
    }
    const parsed = SkillFile.parse(directory, filepath, content)
    if (parsed._tag === "Skipped") {
      reject(file, parsed.reason)
      yield* Effect.logDebug("skill file skipped", {
        filepath,
        reason: parsed.reason,
        ...(parsed.reason === "frontmatter" ? { issue: parsed.issue } : {}),
      })
      continue
    }
    const previous = scan.skills.get(parsed.skill.id)
    if (previous && previous.info.path !== file) {
      scan.rejected.push({ ...previous.discovered, reason: "duplicate-id" })
    }
    scan.skills.set(parsed.skill.id, { info: parsed.skill, discovered: diagnosticPath(file) })
    ids.push(parsed.skill.id)
  }
  return { root: { path: displayPath(directory) ?? REDACTED, exists: candidates.exists }, ids }
})

function publishScan(editor: Skill.Editor, scan: ReturnType<typeof newScan>) {
  for (const skill of scan.skills.values()) editor.add(skill.info, undefined, undefined, skill.discovered)
  editor.reportDiscovery(scan)
}

const sourceDirectories = [".claude", ".agents"] as const

function isCompatibilitySource(
  roots: { readonly claude: readonly string[]; readonly agents: readonly string[] },
  file: string,
) {
  return (
    sourceDirectories.some((name) => path.basename(file) === name) ||
    [...roots.claude, ...roots.agents].some((root) => FSUtil.contains(root, file))
  )
}
