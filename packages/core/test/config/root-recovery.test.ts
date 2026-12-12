import { expect } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Deferred, Duration, Effect, Fiber, Layer, Stream } from "effect"
import { Agent } from "@opencode/core/agent"
import { Command } from "@opencode/core/command"
import { Config } from "@opencode/core/config"
import { Credential } from "@opencode/core/credential"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { Instance } from "@opencode/core/instance"
import { InstructionDiscovery } from "@opencode/core/instruction-discovery"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-services"
import { Permission } from "@opencode/core/permission"
import { Plugin } from "@opencode/core/plugin"
import { AbsolutePath } from "@opencode/core/schema"
import { Skill } from "@opencode/core/skill"
import { WellKnown } from "@opencode/core/wellknown"
import { Global } from "@opencode/util/global"
import { FSUtil } from "@opencode/util/fs-util"
import type { LayerNode } from "@opencode/util/effect/layer-node"
import { emptyCredentialNode, emptyWellknownNode } from "../fixture/config-nodes"
import { makeLocationServiceMap } from "../fixture/location-service-map"
import { offlineModels } from "../fixture/models"
import { tmpdirScoped } from "../fixture/tmpdir"
import { waitUntil } from "../lib/eventually"
import { testEffect } from "../lib/effect"

const it = testEffect(AppNodeBuilder.build(Watcher.node))

const plugin = (id: string, revision: number) => `export default {
  id: "${id}",
  async setup(ctx) {
    await ctx.command.transform((editor) => editor.add({ name: "${id}-${revision}", execute: async () => {} }))
  },
}`

const writeTree = async (root: string, config: string, id: string, revision: number) => {
  const name = `${id}-${revision}`
  const effect = revision === 2 ? "deny" : "allow"
  await Bun.write(path.join(config, "opencode.json"), JSON.stringify({ instructions: ["notes/*.md"] }))
  await Bun.write(
    path.join(config, "agents", `${id}.md`),
    `---\ndescription: ${name}\nmode: subagent\npermissions: [{ action: edit, resource: "*", effect: ${effect} }]\n---\n${name}\n`,
  )
  await Bun.write(path.join(config, "skills", id, "SKILL.md"), `---\nname: ${id}\ndescription: ${name}\n---\n${name}\n`)
  await Bun.write(path.join(config, "plugins", id, "index.ts"), plugin(id, revision))
  await Bun.write(path.join(root, "AGENTS.md"), name)
  await Bun.write(path.join(root, "notes", "current.md"), name)
}

const locations = Effect.fnUntraced(function* (
  home: string,
  config: string,
  onRead?: (file: string) => Effect.Effect<void>,
) {
  const watcher = yield* Watcher.Service
  const map = yield* makeLocationServiceMap((ref) => Instance.layer(ref, { replacements }), {
    idleTimeToLive: Duration.infinity,
  })
  const replacements: LayerNode.Replacements = [
    offlineModels,
    Credential.node.replace(emptyCredentialNode),
    WellKnown.node.replace(emptyWellknownNode),
    Watcher.node.replace(Layer.succeed(Watcher.Service, watcher)),
    Global.node.replace(
      Global.layerWith({
        home,
        config,
        data: path.join(home, "data"),
        cache: path.join(home, "cache"),
        state: path.join(home, "state"),
      }),
    ),
    Config.node.replace(Config.configured({ system: false })),
    LocationServiceMap.node.replace(Layer.succeed(LocationServiceMap.Service, map)),
    Instance.node.replace(
      Layer.succeed(Instance.Service, { provide: (session) => Effect.provide(map.get(session.location)) }),
    ),
    ...(onRead
      ? [
          FSUtil.node.replace(
            Layer.effect(
              FSUtil.Service,
              Effect.gen(function* () {
                const fs = yield* FSUtil.Service
                return {
                  ...fs,
                  readFileStringSafe: (file) =>
                    Effect.suspend(() => onRead(file)).pipe(Effect.andThen(fs.readFileStringSafe(file))),
                }
              }),
            ).pipe(Layer.provide(AppNodeBuilder.build(FSUtil.node))),
          ),
        ]
      : []),
  ]
  return map
})

const instance = Effect.fnUntraced(function* (map: LocationServiceMap.Interface, directory: string) {
  const context = yield* map.contextEffect(Location.Ref.make({ directory: AbsolutePath.make(directory) }))
  yield* Effect.provideContext(
    Plugin.Service.use((plugins) => plugins.awaitActivation),
    context,
  )
  return context
})

const checkTree = (id: string, revision: number, root: string, notes = true) =>
  Effect.gen(function* () {
    const agents = yield* Agent.Service
    const skills = yield* Skill.Service
    const instructions = yield* InstructionDiscovery.Service
    const commands = yield* Command.Service
    const name = `${id}-${revision}`
    const agent = yield* agents.get(Agent.ID.make(id))
    const files = yield* instructions.list()
    return (
      agent?.description === name &&
      Permission.evaluate("edit", "file.txt", agent.permissions).effect === (revision === 2 ? "deny" : "allow") &&
      (yield* skills.list()).some((item) => item.id === id && item.description === name) &&
      Array.isArray(files) &&
      files.some((file) => file.path === path.join(root, "AGENTS.md") && file.content === name) &&
      (!notes || files.some((file) => file.path === path.join(root, "notes", "current.md") && file.content === name)) &&
      (yield* commands.get(name)) !== undefined &&
      !(yield* commands.get(`${id}-${revision - 1}`))
    )
  })

for (const scenario of ["renamed replacement", "deletion with a gap"] as const) {
  it.live(`recovers workspace sources after ${scenario} and sees later edits`, () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const workspace = path.join(tmp.path, "workspace")
      const staged = path.join(tmp.path, "staged")
      const global = path.join(tmp.path, "global")
      const home = path.join(tmp.path, "home")
      const write = (root: string, revision: number) =>
        Effect.promise(() => writeTree(root, path.join(root, ".opencode"), "workspace-probe", revision))
      yield* write(workspace, 1)
      const addPlugin = Effect.promise(() =>
        Bun.write(path.join(workspace, "external", "index.ts"), plugin("external-probe", 3)),
      )
      // The target does not exist at boot. The replacement brings back an empty
      // directory, so the next nested write needs the upgraded directory watch.
      const configured = path.join(workspace, "opencode.json")
      yield* Effect.promise(() => Bun.write(configured, JSON.stringify({ plugins: ["./external"] })))
      const map = yield* locations(home, global)
      const ctx = yield* instance(map, workspace)
      const check = (revision: number) =>
        checkTree("workspace-probe", revision, workspace).pipe(Effect.provideContext(ctx))
      expect(yield* check(1)).toBe(true)
      yield* write(staged, 2)
      yield* Effect.promise(async () => {
        await fs.copyFile(configured, path.join(staged, "opencode.json"))
        await fs.mkdir(path.join(staged, "external"))
      })

      if (scenario === "deletion with a gap") {
        const removed = yield* Config.Service.use((config) =>
          config.changes().pipe(
            Stream.filter((update) => update.path === configured && update.type === "delete"),
            Stream.runHead,
          ),
        ).pipe(Effect.provideContext(ctx), Effect.forkScoped({ startImmediately: true }))
        yield* Effect.promise(() => fs.rm(workspace, { recursive: true }))
        yield* Fiber.join(removed).pipe(Effect.timeout("10 seconds"))
        yield* waitUntil(
          Config.Service.use((config) => config.entries()).pipe(
            Effect.provideContext(ctx),
            Effect.map(
              (items) =>
                !items.some((item) => item.type === "directory" && item.path === path.join(workspace, ".opencode")),
            ),
          ),
        )
      } else {
        // Keep the old directory alive, so an inode-bound watch can still appear healthy.
        yield* Effect.promise(() => fs.rename(workspace, path.join(tmp.path, "retired")))
      }
      yield* Effect.promise(() => fs.rename(staged, workspace))
      yield* waitUntil(check(2))
      yield* write(workspace, 3)
      yield* waitUntil(check(3))
      yield* addPlugin
      yield* waitUntil(
        Command.Service.use((commands) => commands.get("external-probe-3")).pipe(
          Effect.provideContext(ctx),
          Effect.map(Boolean),
        ),
      )
    }),
  )
}

it.live("recovers a shared global config watch for two nested Locations and sees the next edit", () =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped()
    const workspace = path.join(tmp.path, "workspace")
    const nested = path.join(workspace, "nested")
    const global = path.join(tmp.path, "global")
    const staged = path.join(tmp.path, "staged")
    const home = path.join(tmp.path, "home")
    yield* Effect.promise(() => fs.mkdir(nested, { recursive: true }))
    const write = (root: string, revision: number) =>
      Effect.promise(() => writeTree(root, root, "global-probe", revision))
    yield* write(global, 1)
    const map = yield* locations(home, global)
    const outer = yield* instance(map, workspace)
    const inner = yield* instance(map, nested)
    const check = (revision: number) =>
      Effect.gen(function* () {
        const recovered = checkTree("global-probe", revision, global, false)
        const first = yield* recovered.pipe(Effect.provideContext(outer))
        return first && (yield* recovered.pipe(Effect.provideContext(inner)))
      })
    expect(yield* check(1)).toBe(true)
    yield* write(staged, 2)
    yield* Effect.promise(async () => {
      await fs.rename(global, path.join(tmp.path, "retired"))
      await fs.rename(staged, global)
    })
    yield* waitUntil(check(2))
    yield* write(global, 3)
    yield* waitUntil(check(3))
  }),
)

const nativeIt = testEffect(Watcher.nativeLayer)

it.live("recovers a configured instruction glob after its matched directory disappears", () =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped()
    const workspace = path.join(tmp.path, "workspace")
    const notes = path.join(tmp.path, "notes")
    const policy = path.join(notes, "policy.md")
    yield* Effect.promise(async () => {
      await Bun.write(
        path.join(workspace, "opencode.json"),
        JSON.stringify({ instructions: [path.join(notes, "*.md")] }),
      )
      await Bun.write(policy, "first")
    })
    const map = yield* locations(path.join(tmp.path, "home"), path.join(tmp.path, "global"))
    const context = yield* instance(map, workspace)
    const content = InstructionDiscovery.Service.use((discovery) => discovery.list()).pipe(
      Effect.provideContext(context),
      Effect.map((files) => (Array.isArray(files) ? files.find((file) => file.path === policy)?.content : undefined)),
    )
    expect(yield* content).toBe("first")
    yield* Effect.promise(() => fs.rename(notes, path.join(tmp.path, "retired")))
    yield* waitUntil(content.pipe(Effect.map((value) => value === undefined)))
    yield* Effect.promise(() => Bun.write(policy, "recreated"))
    yield* waitUntil(content.pipe(Effect.map((value) => value === "recreated")))
  }),
)

nativeIt.live("keeps a configured instruction glob watched after a rescan of an empty replacement", () =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped()
    const workspace = path.join(tmp.path, "workspace")
    const notes = path.join(tmp.path, "notes")
    const policy = path.join(notes, "policy.md")
    const ambient = path.join(workspace, "AGENTS.md")
    const native = yield* Watcher.Native
    const ready = yield* Deferred.make<void>()
    const poll = yield* Deferred.make<void>()
    const watcher = Watcher.layer().pipe(
      Layer.provide(
        Layer.succeed(Watcher.Native, {
          subscribe: (input) =>
            native
              .subscribe(input)
              .pipe(
                Effect.tap((subscription) =>
                  subscription && input.target === policy ? Deferred.succeed(ready, undefined) : Effect.void,
                ),
              ),
          statRoot: (root) =>
            Effect.gen(function* () {
              // Make the ambient rescan run before the instruction watch notices the swap.
              if (root === notes && (yield* Deferred.isDone(ready))) yield* Deferred.await(poll)
              return yield* native.statRoot?.(root) ?? Effect.die("expected a filesystem backend")
            }),
        }),
      ),
    )
    yield* Effect.promise(async () => {
      await Bun.write(
        path.join(workspace, "opencode.json"),
        JSON.stringify({ instructions: [path.join(notes, "*.md")] }),
      )
      await Bun.write(policy, "first")
    })
    yield* Effect.gen(function* () {
      const map = yield* locations(path.join(tmp.path, "home"), path.join(tmp.path, "global"))
      const context = yield* instance(map, workspace)
      const list = InstructionDiscovery.Service.use((discovery) => discovery.list()).pipe(
        Effect.provideContext(context),
      )
      const has = (path: string, content: string) =>
        list.pipe(
          Effect.map(
            (files) => Array.isArray(files) && files.some((file) => file.path === path && file.content === content),
          ),
        )
      expect(yield* has(policy, "first")).toBe(true)
      yield* Deferred.await(ready).pipe(Effect.timeout("5 seconds"))
      yield* Effect.promise(async () => {
        await fs.rename(notes, path.join(tmp.path, "retired"))
        await fs.mkdir(notes)
        await Bun.write(ambient, "rescan")
      })
      yield* waitUntil(has(ambient, "rescan"))
      expect(yield* has(policy, "first")).toBe(false)
      yield* Effect.promise(() => Bun.write(policy, "recreated"))
      yield* Deferred.succeed(poll, undefined)
      yield* waitUntil(has(policy, "recreated"))
    }).pipe(Effect.provide(watcher))
  }),
)

const trackWatches = Effect.fnUntraced(function* (type: "file" | "entries", matches: (target: string) => boolean) {
  const native = yield* Watcher.Native
  const active = new Set<string>()
  const layer = Watcher.layer().pipe(
    Layer.provide(
      Layer.succeed(Watcher.Native, {
        ...native,
        subscribe: (input) =>
          native.subscribe(input).pipe(
            Effect.map((subscription) => {
              if (!subscription || input.type !== type || !matches(input.target)) return subscription
              active.add(input.target)
              return {
                unsubscribe: async () => {
                  await subscription.unsubscribe()
                  active.delete(input.target)
                },
              }
            }),
          ),
      }),
    ),
  )
  return { active, layer }
})

nativeIt.live("releases native watches for retired glob matches beyond the recovery window", () =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped()
    const workspace = path.join(tmp.path, "workspace")
    const notes = path.join(tmp.path, "notes")
    const retired = Array.from({ length: 24 }, (_, index) => path.join(notes, `${index}.md`))
    const current = path.join(notes, "current.md")
    const watches = yield* trackWatches("file", (target) => path.dirname(target) === notes)
    yield* Effect.promise(async () => {
      await Bun.write(
        path.join(workspace, "opencode.json"),
        JSON.stringify({ instructions: [path.join(notes, "*.md")] }),
      )
      await Promise.all([...retired, current].map((file) => Bun.write(file, "notes")))
    })
    yield* Effect.gen(function* () {
      const map = yield* locations(path.join(tmp.path, "home"), path.join(tmp.path, "global"))
      const context = yield* instance(map, workspace)
      const list = InstructionDiscovery.Service.use((discovery) => discovery.list()).pipe(
        Effect.provideContext(context),
      )
      expect(yield* list).toHaveLength(25)
      yield* waitUntil(Effect.sync(() => watches.active.size === 25))

      yield* Effect.promise(() => Promise.all(retired.map((file) => fs.rm(file))))
      yield* waitUntil(list.pipe(Effect.map((files) => Array.isArray(files) && files.length === 1)))
      yield* waitUntil(Effect.sync(() => watches.active.size <= 17))
      expect(watches.active.has(current)).toBe(true)
    }).pipe(Effect.provide(watches.layer))
  }),
)

nativeIt.live("releases ancestor watches when a workspace becomes a link to the global config directory", () =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped()
    const workspace = path.join(tmp.path, "workspace")
    const global = path.join(tmp.path, "global")
    const watches = yield* trackWatches("entries", (target) => FSUtil.contains(target, tmp.path))
    yield* Effect.promise(() => fs.mkdir(workspace))
    yield* Effect.gen(function* () {
      const map = yield* locations(path.join(tmp.path, "home"), global)
      yield* instance(map, workspace)
      yield* waitUntil(Effect.sync(() => watches.active.has(tmp.path)))
      yield* Effect.promise(async () => {
        await fs.rename(workspace, path.join(tmp.path, "retired"))
        await fs.symlink(global, workspace, "junction")
      })
      yield* waitUntil(Effect.sync(() => watches.active.size === 0))
    }).pipe(Effect.provide(watches.layer))
  }),
)

nativeIt.live("keeps unrelated child creates and deletes out of config reloads across a shared root replacement", () =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped()
    const workspace = path.join(tmp.path, "workspace")
    const nested = path.join(workspace, "nested")
    const home = path.join(tmp.path, "home")
    const config = path.join(tmp.path, "global")
    const file = path.join(workspace, "opencode.json")
    const native = yield* Watcher.Native
    let scans = 0
    let checks = 0
    const recording = Watcher.layer().pipe(
      Layer.provide(
        Layer.succeed(Watcher.Native, {
          ...native,
          statRoot: (root) =>
            (native.statRoot?.(root) ?? Effect.die("expected a filesystem backend")).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  if (root === workspace) checks++
                }),
              ),
            ),
        }),
      ),
    )
    yield* Effect.promise(async () => {
      await fs.mkdir(nested, { recursive: true })
      await Bun.write(file, JSON.stringify({ shell: "first" }))
    })
    yield* Effect.gen(function* () {
      const globalFile = path.join(config, "opencode.json")
      const resume = yield* Deferred.make<void>()
      let restoring = false
      let waiting = 0
      const map = yield* locations(home, config, (read) => {
        if (read === file) scans++
        if (!restoring || read !== globalFile) return Effect.void
        waiting++
        return Deferred.await(resume)
      })
      const outer = yield* instance(map, workspace)
      const inner = yield* instance(map, nested)
      const expectShell = (shell: string | undefined) =>
        Effect.gen(function* () {
          const check = Config.Service.use((service) => service.entries()).pipe(
            Effect.map((entries) => Config.latest(entries, "shell") === shell),
          )
          const first = yield* check.pipe(Effect.provideContext(outer))
          return first && (yield* check.pipe(Effect.provideContext(inner)))
        })
      expect(yield* expectShell("first")).toBe(true)
      yield* Effect.promise(async () => {
        const staged = path.join(tmp.path, "staged")
        await fs.mkdir(path.join(staged, "nested"), { recursive: true })
        await Bun.write(path.join(staged, "opencode.json"), JSON.stringify({ shell: "second" }))
        await fs.rename(workspace, path.join(tmp.path, "retired"))
        await fs.rename(staged, workspace)
      })
      yield* waitUntil(expectShell("second"))
      yield* Effect.promise(() => Bun.write(file, JSON.stringify({ shell: "third" })))
      yield* waitUntil(expectShell("third"))
      const ready = checks
      yield* waitUntil(Effect.sync(() => checks >= ready + 2))
      const before = scans
      yield* Effect.promise(async () => {
        for (const root of [workspace, tmp.path]) {
          const child = path.join(root, "unrelated")
          await fs.mkdir(child)
          await fs.rmdir(child)
        }
      })
      const done = checks
      // Two observed poll ticks give native notifications and config's debounce time to drain.
      yield* waitUntil(Effect.sync(() => checks >= done + 2))
      expect(scans).toBe(before)

      yield* Effect.promise(async () => {
        await fs.rename(workspace, path.join(tmp.path, "parked"))
        await fs.writeFile(workspace, "temporarily not a directory")
      })
      yield* waitUntil(expectShell(undefined))

      // Pause both reloads after discovery skipped the missing ancestors. Restoring before
      // reconciliation must not drop the parked watches that will report the replacement.
      restoring = true
      yield* Effect.promise(() => Bun.write(globalFile, "{}"))
      yield* waitUntil(Effect.sync(() => waiting === 2))
      yield* Effect.promise(async () => {
        await fs.unlink(workspace)
        await fs.rename(path.join(tmp.path, "parked"), workspace)
        await Bun.write(file, JSON.stringify({ shell: "restored" }))
      })
      restoring = false
      yield* Deferred.succeed(resume, undefined)
      yield* waitUntil(expectShell("restored"))
      yield* Effect.promise(() => Bun.write(file, JSON.stringify({ shell: "edited" })))
      yield* waitUntil(expectShell("edited"))
    }).pipe(Effect.provide(recording))
  }),
)
