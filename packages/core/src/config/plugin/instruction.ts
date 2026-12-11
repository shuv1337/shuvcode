export * as ConfigInstructionPlugin from "./instruction.js"

import { define } from "@opencode/plugin/effect/plugin"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { containsDirectory } from "@opencode/util/path"
import path from "path"
import { Effect, FiberMap, PlatformError, PubSub, Result, Semaphore, Stream } from "effect"
import { HttpClient, HttpClientRequest } from "effect/http"
import { Config } from "../../config.js"
import { Environment } from "../../environment/index.js"
import { Watcher } from "../../filesystem/watcher.js"
import { InstructionDiscovery } from "../../instruction-discovery.js"
import { Instructions } from "../../instructions/index.js"
import { Location } from "../../location.js"
import { SessionInstructions } from "../../session/instructions.js"

const decoder = new TextDecoder()

type Loaded =
  | { readonly type: "available"; readonly files: InstructionDiscovery.File[] }
  | { readonly type: "unavailable" }

export const Plugin = define({
  id: "opencode.config.instruction",
  effect: Effect.fn(function* (ctx) {
    const discovery = yield* InstructionDiscovery.Service
    // Activate even when both discovery scopes are disabled: configured `instructions`
    // entries are explicit requests, not discovery.
    yield* Effect.gen(function* () {
      const config = yield* Config.Service
      const environment = yield* Environment.Service
      const fs = yield* FSUtil.Service
      const global = yield* Global.Service
      const http = HttpClient.filterStatusOk(yield* HttpClient.HttpClient)
      const location = yield* Location.Service
      const watcher = yield* Watcher.Service
      const changes = yield* PubSub.sliding<string>(1)
      const watches = yield* FiberMap.make<string>()
      const matchedBySource = new Map<string, Set<string>>()
      const parked = new Set<string>()
      const lock = Semaphore.makeUnsafe(1)
      const rules = environment.path
      const home = environment.available ? yield* fs.resolve(global.home) : undefined
      // Non-local locations (remote workspaces, bare workerd) skip the eager project walk and host
      // watchers here; SessionCwdInstructions loads remote workspace instructions lazily per step.
      const project = Effect.gen(function* () {
        if (!environment.local || !discovery.project) return
        const start = yield* fs.resolve(location.directory)
        const root = yield* fs.resolve(location.project.directory)
        if (!containsDirectory(root, start)) return
        const stop = home !== undefined && containsDirectory(home, start) ? home : root
        return { start, root, stop }
      })
      const names = InstructionDiscovery.filenames(discovery)
      // ~/.claude/CLAUDE.md stands in for the global AGENTS.md when it is missing.
      const globalFiles =
        home !== undefined
          ? [
              path.join(global.config, "AGENTS.md"),
              ...(discovery.claude ? [path.join(home, ".claude", "CLAUDE.md")] : []),
            ]
          : []
      const loaded: { current: Loaded } = { current: { type: "available", files: [] } }
      const configured: { sources: string[]; remote: Map<string, InstructionDiscovery.File> } = {
        sources: [],
        remote: new Map(),
      }

      const publish = (update: Watcher.Update) => PubSub.publish(changes, update.path).pipe(Effect.asVoid)
      const watchFile = Effect.fnUntraced(function* (file: string) {
        if (FiberMap.hasUnsafe(watches, file)) return
        const updates = yield* watcher.subscribe(
          { path: file, type: "file" },
          // Catch writes between the read and native watch readiness.
          PubSub.publish(changes, file).pipe(Effect.asVoid),
        )
        yield* FiberMap.run(
          watches,
          file,
          updates.pipe(
            Stream.runForEach((update) =>
              Effect.suspend(() => {
                if (Watcher.isRootChange(update)) parked.add(file)
                return publish(update)
              }),
            ),
          ),
          { startImmediately: true },
        )
      })
      // Host-local global and configured files live on this server, never inside a remote workspace sandbox.
      const readHost = (filepath: string) =>
        environment.local ? SessionInstructions.readFile(environment, filepath) : readHostFile(fs, filepath)

      const globalSource = Effect.fn("ConfigInstructionPlugin.globalSource")(function* (files: readonly string[]) {
        if (!discovery.global) return []
        const outcomes = yield* Effect.forEach(files, readHost, { concurrency: "unbounded" })
        const found = outcomes.find((outcome) => outcome !== undefined)
        return found instanceof InstructionDiscovery.File ? [found] : found === undefined ? [] : found
      })

      const projectSource = Effect.fn("ConfigInstructionPlugin.projectSource")(function* (
        paths: { start: string; stop: string } | undefined,
        excluded: ReadonlySet<string>,
      ) {
        if (!paths) return []
        const discovered = yield* SessionInstructions.discoverUp({
          environment,
          ...paths,
          names,
          exclude: excluded,
        })
        return discovered.unavailable ? Instructions.unavailable : discovered.files
      })

      // Relative patterns search upward from the location to the project root. Without
      // project discovery they resolve against the global config directory instead.
      const match = Effect.fn("ConfigInstructionPlugin.match")(function* (
        source: string,
        paths: { start: string; root: string } | undefined,
      ) {
        const expanded = source.startsWith("~/") ? path.join(global.home, source.slice(2)) : source
        const options = { absolute: true, include: "file", dot: true } as const
        if (path.isAbsolute(expanded)) {
          // Keep literal directories working as before. When no literal parent exists, treat
          // the whole source as a glob (`~/notes/**/*.md`) with `/` separators.
          const directory = path.dirname(expanded)
          const hasLiteralParent = yield* fs.isDir(directory)
          return yield* fs
            .scan(hasLiteralParent ? path.basename(expanded) : expanded.replaceAll(path.sep, "/"), {
              ...options,
              ...(hasLiteralParent ? { cwd: directory } : {}),
            })
            .pipe(Effect.orElseSucceed(() => [] as string[]))
        }
        if (paths) return yield* fs.globUp(expanded, paths.start, paths.root)
        if (!discovery.global) return []
        return yield* fs
          .scan(expanded, { ...options, cwd: global.config })
          .pipe(Effect.orElseSucceed(() => [] as string[]))
      })

      const configuredSource = Effect.fn("ConfigInstructionPlugin.configuredSource")(function* (
        paths: { start: string; root: string } | undefined,
        watched: Set<string>,
      ) {
        const files: InstructionDiscovery.File[] = []
        const seen = new Set<string>()
        let unavailable = false
        for (const source of configured.sources) {
          if (isUrl(source)) {
            const file = configured.remote.get(source)
            if (file) files.push(file)
            continue
          }
          if (!environment.available) continue
          const matched = new Set<string>()
          for (const item of (yield* match(source, paths)).toSorted()) {
            const resolved = yield* fs.resolve(item)
            matched.add(resolved)
            parked.delete(resolved)
            if (seen.has(resolved)) continue
            seen.add(resolved)
            const found = yield* readHost(resolved)
            if (found === Instructions.unavailable) {
              unavailable = true
              continue
            }
            if (found instanceof InstructionDiscovery.File) files.push(found)
          }
          if (!environment.local) continue
          // Keep a still-configured glob's parked file watches even if their
          // directories reappear before their matching files do.
          for (const file of matchedBySource.get(source) ?? []) {
            if (matched.has(file) || !FiberMap.hasUnsafe(watches, file)) continue
            if (!parked.has(file) && (yield* fs.isDir(path.dirname(file)))) continue
            parked.add(file)
            matched.add(file)
          }
          matchedBySource.set(source, matched)
          for (const file of matched) watched.add(file)
        }
        return unavailable ? Instructions.unavailable : files
      })

      // Fetch remote instructions on initial config load and config.updated, not on filesystem rescans.
      // A failed fetch keeps the last good copy or skips the URL, so an unreachable URL
      // never makes the whole instruction set unavailable.
      const reconfigure = Effect.fn("ConfigInstructionPlugin.reconfigure")(
        function* () {
          const entries = yield* config.entries()
          const sources = Array.from(
            new Set(entries.flatMap((entry) => (entry.type === "document" ? (entry.info.instructions ?? []) : []))),
          )
          const fetched = yield* Effect.forEach(
            sources.filter(isUrl),
            (url) =>
              HttpClientRequest.get(url).pipe(
                http.execute,
                Effect.flatMap((response) => response.text),
                Effect.timeout("5 seconds"),
                Effect.map((content) => new InstructionDiscovery.File({ path: url, content })),
                Effect.catchCause((cause) =>
                  Effect.logWarning("failed to fetch instruction url", { url, cause }).pipe(
                    Effect.as(configured.remote.get(url)),
                  ),
                ),
              ),
            { concurrency: 4 },
          )
          configured.sources = sources
          for (const source of matchedBySource.keys()) if (!sources.includes(source)) matchedBySource.delete(source)
          configured.remote = new Map(
            fetched.filter((file) => file !== undefined).map((file) => [file.path, file] as const),
          )
        },
        (effect) => lock.withPermit(effect),
      )

      const isolate = <A, E, R>(source: string, effect: Effect.Effect<A, E, R>) =>
        effect.pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("failed to load instruction source", { source, cause }).pipe(
              Effect.as(Instructions.unavailable),
            ),
          ),
        )

      const refresh = Effect.fn("ConfigInstructionPlugin.refresh")(
        function* (file?: string) {
          const paths = yield* project
          const resolvedGlobal = yield* Effect.forEach(globalFiles, (file) => fs.resolve(file), {
            concurrency: "unbounded",
          })
          const watched = new Set(discovery.global ? [...globalFiles, ...resolvedGlobal] : [])
          // An upward walk from below the global config directory can reach its instructions.
          const excluded = new Set(discovery.global ? [] : resolvedGlobal)
          if (paths) {
            for (const directory of SessionInstructions.ancestors(paths.start, paths.stop, rules)) {
              for (const name of names) {
                const file = rules.join(directory, name)
                if (!excluded.has(file)) watched.add(file)
              }
            }
          }
          if (environment.local) yield* Effect.forEach(watched, watchFile, { discard: true })
          const sources = yield* Effect.all({
            global: isolate("global", globalSource(resolvedGlobal)),
            project: isolate("project", projectSource(paths, excluded)),
            configured: isolate("configured", configuredSource(paths, watched)),
          })
          if (environment.local) {
            for (const [file] of Array.from(watches)) {
              if (watched.has(file)) continue
              yield* FiberMap.remove(watches, file)
              parked.delete(file)
            }
            yield* Effect.forEach(watched, watchFile, { discard: true })
          }
          loaded.current =
            Array.isArray(sources.global) && Array.isArray(sources.project) && Array.isArray(sources.configured)
              ? { type: "available", files: [...sources.global, ...sources.project, ...sources.configured] }
              : { type: "unavailable" }
          if (!file) return
          yield* Effect.logDebug("instructions rescanned", {
            file,
            instructions:
              loaded.current.type === "available" ? loaded.current.files.map((item) => item.path) : "unavailable",
          })
        },
        (effect, ..._args: [file?: string]) => lock.withPermit(effect),
      )

      // Editor saves arrive as bursts of watcher events; settle before rescanning once. Subscribe
      // before debouncing so no update slips through while the debounce starts its pull.
      const updates = yield* PubSub.subscribe(changes)
      yield* Stream.fromSubscription(updates).pipe(
        Stream.debounce("100 millis"),
        Stream.runForEach((file) => refresh(file).pipe(Effect.andThen(discovery.reload()))),
        Effect.forkScoped({ startImmediately: true }),
      )
      yield* config
        .changes()
        .pipe(
          Stream.filter(Watcher.isRootChange),
          Stream.runForEach(publish),
          Effect.forkScoped({ startImmediately: true }),
        )
      // Subscribe before the first config read so an update in between still triggers a reload.
      yield* ctx.event.subscribe({ types: ["config.updated"] }).pipe(
        Stream.runForEach(() => reconfigure().pipe(Effect.andThen(refresh()), Effect.andThen(discovery.reload()))),
        Effect.forkScoped({ startImmediately: true }),
      )
      yield* reconfigure()
      yield* refresh()
      yield* discovery.transform((editor) => {
        if (loaded.current.type === "unavailable") {
          editor.unavailable()
          return
        }
        for (const file of loaded.current.files) editor.add(file)
      })
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("failed to activate instruction source", { cause }).pipe(
          Effect.andThen(discovery.transform((editor) => editor.unavailable())),
          Effect.asVoid,
        ),
      ),
    )
  }),
})

const readHostFile = Effect.fn("ConfigInstructionPlugin.readHostFile")(function* (
  fs: FSUtil.Interface,
  filepath: string,
) {
  const info = yield* Effect.result(fs.stat(filepath))
  if (Result.isFailure(info)) return isMissingOrDenied(info.failure) ? undefined : Instructions.unavailable
  if (info.success.type !== "File" || info.success.size > BigInt(SessionInstructions.MAX_BYTES)) return undefined
  const bytes = yield* Effect.result(
    Stream.mkUint8Array(fs.stream(filepath, { bytesToRead: SessionInstructions.MAX_BYTES + 1 })),
  )
  if (Result.isFailure(bytes)) return isMissingOrDenied(bytes.failure) ? undefined : Instructions.unavailable
  if (bytes.success.byteLength > SessionInstructions.MAX_BYTES) return undefined
  return new InstructionDiscovery.File({ path: filepath, content: decoder.decode(bytes.success) })
})

function isMissingOrDenied(error: PlatformError.PlatformError) {
  if (error.reason._tag === "NotFound" || FSUtil.isAccessDenied(error)) return true
  const cause = error.reason.cause
  return (
    cause !== null &&
    typeof cause === "object" &&
    "code" in cause &&
    (cause.code === "ENOTDIR" || cause.code === "EISDIR")
  )
}

function isUrl(source: string) {
  return URL.canParse(source) && /^https?:$/.test(new URL(source).protocol)
}
