import fs from "fs/promises"
import path from "path"
import { describe, expect } from "bun:test"
import { Deferred, Effect, Fiber, Layer } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Permission } from "@opencode/core/permission"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { Skill } from "@opencode/core/skill"
import { Config } from "@opencode/core/config"
import { Bus } from "@opencode/core/bus"
import { SkillTool } from "@opencode/core/tool/plugin/skill"
import { Tool } from "@opencode/core/tool"
import { tmpdirScoped } from "./fixture/tmpdir"
import { Image } from "@opencode/core/image"
import { it } from "./lib/effect"
import { imagePassthrough } from "./lib/image"
import { permissionLayer } from "./lib/permission"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { FSUtil } from "@opencode/util/fs-util"
import { toolIdentity, executeTool, registerToolPlugin, toolDefinitions, toolNodeReplacements } from "./lib/tool"
import { registerIntegrationPolicy, setOrganizationPolicy } from "./fixture/policy"

const skillToolNode = makeLocationNode({
  name: "test/skill-tool-plugin",
  layer: Layer.effectDiscard(registerToolPlugin(SkillTool.Plugin)),
  deps: [Tool.node, FSUtil.node, Skill.node, Permission.node],
})

const sessionID = Session.ID.make("ses_skill_tool_test")

describe("SkillTool", () => {
  it.effect("refuses a policy-blocked skill before authorization or content preparation", () =>
    Effect.gen(function* () {
      const skills = yield* Skill.Service
      const tools = yield* Tool.Service
      // This path does not exist; an attempted content scan would fail the test.
      yield* skills.transform((editor) =>
        editor.add(
          Skill.Info.make({
            id: Skill.ID.make("private"),
            name: Skill.Name.make("Private"),
            path: AbsolutePath.make("/unavailable/private/SKILL.md"),
            content: "Private instructions",
          }),
        ),
      )
      yield* setOrganizationPolicy([{ action: "integration.use", resource: "skill:private", effect: "deny" }])
      yield* registerIntegrationPolicy({ skill: skills })
      expect(
        yield* executeTool(tools, {
          sessionID,
          ...toolIdentity,
          call: { type: "tool-call", id: "call-policy-denied-skill", name: "skill", input: { id: "private" } },
        }),
      ).toEqual({ status: "error", error: { type: "tool.execution", message: "Unable to load skill private" } })
    }).pipe(
      Effect.provide(
        AppNodeBuilder.build(LayerNode.group([Tool.node, skillToolNode, Skill.node, Config.node, Bus.node]), [
          Config.node.replace(Config.testLayer()),
          Permission.node.replace(permissionLayer({ assert: () => Effect.die("Blocked skill reached authorization") })),
          Image.node.replace(imagePassthrough),
        ]),
      ),
    ),
  )

  it.effect("keeps an approved skill call on the registry entry it asked for", () =>
    Effect.gen(function* () {
      const requested = yield* Deferred.make<Permission.AssertInput>()
      const approve = yield* Deferred.make<void>()
      const assertions: Permission.AssertInput[] = []
      const permission = permissionLayer({
        assert: (input) =>
          Effect.gen(function* () {
            assertions.push(input)
            yield* Deferred.succeed(requested, input)
            yield* Deferred.await(approve)
          }),
      })
      const layer = AppNodeBuilder.build(
        LayerNode.group([Tool.node, skillToolNode, Skill.node]),
        toolNodeReplacements(permission),
      )

      yield* Effect.gen(function* () {
        const skills = yield* Skill.Service
        const tools = yield* Tool.Service
        const id = Skill.ID.make("docs:guide")
        const info = {
          id,
          name: Skill.Name.make("Guide"),
          description: "Guide",
          path: AbsolutePath.make(Skill.uri(id, Skill.manifest)),
        }
        const current = { version: "first", body: "First edition" }
        yield* skills.transform((editor) =>
          editor.add(
            { ...info, content: Effect.succeed(current.body) },
            { [`${current.version}.md`]: "Notes" },
            { type: "mcp", server: "docs", version: current.version },
          ),
        )
        const load = (callID: string) =>
          executeTool(tools, {
            sessionID,
            ...toolIdentity,
            call: { type: "tool-call", id: callID, name: "skill", input: { id } },
          })

        const pending = yield* load("call-first").pipe(Effect.forkChild)
        expect(yield* Deferred.await(requested)).toMatchObject({ save: ["docs:guide@first"] })
        current.version = "second"
        current.body = "Second edition"
        yield* skills.reload()
        yield* Deferred.succeed(approve, undefined)

        const first = yield* Fiber.join(pending)
        expect(first).toMatchObject({ status: "completed" })
        expect(first.output?.content).toContain("First edition")
        expect(first.output?.content).toContain("skill://docs:guide/first.md")
        expect(first.output?.content).not.toContain("Second edition")
        expect(first.output?.content).not.toContain("skill://docs:guide/second.md")

        expect((yield* load("call-second")).output?.content).toContain("Second edition")
        expect(assertions.map((request) => request.save)).toEqual([["docs:guide@first"], ["docs:guide@second"]])
      }).pipe(Effect.provide(layer))
    }),
  )

  it.live("lists available skills, authorizes the selected ID, and loads model-facing content", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const directory = path.join(tmp.path, "effect")
          const location = path.join(directory, "SKILL.md")
          const reference = path.join(directory, "reference.md")
          yield* Effect.promise(() => fs.mkdir(directory, { recursive: true }))
          yield* Effect.promise(() =>
            Promise.all([fs.writeFile(location, "unused"), fs.writeFile(reference, "reference")]),
          )

          const info: Skill.Info = {
            id: Skill.ID.make("effect"),
            name: Skill.Name.make("Effect"),
            description: "Use Effect",
            path: AbsolutePath.make(location),
            content: "# Effect\n\nGuidance",
          }
          const current = { skill: info }
          const assertions: Permission.AssertInput[] = []
          let deny = false
          const permission = permissionLayer({
            assert: (input) =>
              Effect.sync(() => assertions.push(input)).pipe(
                Effect.andThen(
                  deny
                    ? Effect.fail(
                        new Permission.BlockedError({
                          rules: [],
                          permission: input.action,
                          resources: input.resources,
                          reason: "Blocked by Acme's policy",
                        }),
                      )
                    : Effect.void,
                ),
              ),
          })
          const skillToolLayer = AppNodeBuilder.build(
            LayerNode.group([Tool.node, skillToolNode, Skill.node]),
            toolNodeReplacements(permission),
          )

          return yield* Effect.gen(function* () {
            const registry = yield* Tool.Service
            const skills = yield* Skill.Service
            yield* skills.transform((editor) => editor.add(current.skill))
            expect((yield* toolDefinitions(registry))[0]).toMatchObject({
              name: "skill",
              description: SkillTool.description,
            })
            expect(
              yield* executeTool(registry, {
                sessionID,
                ...toolIdentity,
                call: { type: "tool-call", id: "call-skill", name: "skill", input: { id: "effect" } },
              }),
            ).toMatchObject({
              status: "completed",
              content: [{ type: "text", text: Skill.toModelOutput(info, [reference]) }],
            })
            expect(Skill.toModelOutput(info, [reference])).toContain(`Base directory for this skill: ${directory}`)
            expect(
              yield* executeTool(registry, {
                sessionID,
                ...toolIdentity,
                call: { type: "tool-call", id: "call-skill-overflow", name: "skill", input: { id: "effect" } },
              }),
            ).toEqual({
              status: "completed",
              output: { directory, content: Skill.toModelOutput(info, [reference]) },
              content: [{ type: "text", text: Skill.toModelOutput(info, [reference]) }],
              metadata: { name: "Effect", directory },
            })
            expect(assertions).toMatchObject([
              { sessionID, action: "skill", resources: ["effect"], save: ["effect"] },
              { sessionID, action: "skill", resources: ["effect"], save: ["effect"] },
            ])
            expect(
              yield* executeTool(registry, {
                sessionID,
                ...toolIdentity,
                call: { type: "tool-call", id: "call-missing-skill", name: "skill", input: { id: "missing" } },
              }),
            ).toEqual({
              status: "error",
              error: { type: "tool.execution", message: "Unable to load skill missing" },
            })
            deny = true
            const deniedCall = {
              sessionID,
              ...toolIdentity,
              call: { type: "tool-call" as const, id: "call-denied-skill", name: "skill", input: { id: "effect" } },
            }
            expect(yield* executeTool(registry, deniedCall)).toEqual({
              status: "error",
              error: { type: "permission.rejected", message: "Blocked by Acme's policy" },
            })
            const denied = yield* registry.snapshot().pipe(
              Effect.flatMap((tools) => tools.execute(deniedCall)),
              Effect.flip,
            )
            expect(denied.message).toBe("Blocked by Acme's policy")
            deny = false
            const flat = Skill.Info.make({
              id: Skill.ID.make("public"),
              name: Skill.Name.make("Public"),
              description: "Public guidance",
              path: AbsolutePath.make(path.join(tmp.path, "public.md")),
              content: "Public",
            })
            yield* Effect.promise(() =>
              Promise.all([
                fs.writeFile(flat.path, "public"),
                fs.writeFile(path.join(tmp.path, "secret.md"), "secret"),
              ]),
            )
            current.skill = flat
            yield* skills.reload()
            expect(
              yield* executeTool(registry, {
                sessionID,
                ...toolIdentity,
                call: { type: "tool-call", id: "call-flat-skill", name: "skill", input: { id: "public" } },
              }),
            ).toMatchObject({
              status: "completed",
              content: [{ type: "text", text: Skill.toModelOutput(flat, []) }],
            })
          }).pipe(Effect.provide(skillToolLayer))
        }),
      ),
    ),
  )
})
