import fs from "node:fs/promises"
import path from "node:path"
import { Config } from "@opencode/core/config"
import { expect } from "bun:test"
import { Effect } from "effect"
import { withEnv } from "../../core/test/fixture/env"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { serveRoutes } from "./fixture/routes"

it.live("lists configured skills, diagnoses discovery, and reads skill files", () =>
  Effect.gen(function* () {
    const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-skill-endpoint-")))
    const project = path.join(tmp.path, "project")
    const global = path.join(tmp.path, "global")
    const system = path.join(tmp.path, "system")
    const source = path.join(project, "skills")
    const invalid = path.join(source, "invalid", "SKILL.md")
    const displaced = path.join(project, ".agents", "skills", "demo", "SKILL.md")
    const managed = "password=private-managed-secret"
    // Built from parts so secret scanners do not flag this synthetic key block.
    const pem = ["-----BEGIN", "PRIVATE", "KEY-----\nprivate-pem\n-----END", "PRIVATE", "KEY-----"].join(" ")
    const remote = "  https://skills.example.test/catalog/?token=private-url-token"
    const plugin = path.join(project, "broken-skill-plugin.mjs")
    yield* Effect.promise(async () => {
      await fs.mkdir(path.join(source, "demo"), { recursive: true })
      await fs.mkdir(path.dirname(invalid), { recursive: true })
      await fs.mkdir(path.join(project, managed))
      await fs.mkdir(path.dirname(displaced), { recursive: true })
      await fs.mkdir(path.join(project, ".opencode", "skills"), { recursive: true })
      await fs.mkdir(plugin)
      await fs.mkdir(global)
      await fs.mkdir(system)
      await fs.writeFile(path.join(source, "demo", "SKILL.md"), "---\nname: demo\ndescription: Demo skill\n---\nbody\n")
      await fs.writeFile(invalid, "---\nname: [private-frontmatter]\n---\nprivate-body\n")
      await fs.writeFile(displaced, "# Earlier scan\n")
      await fs.writeFile(path.join(project, managed, "SKILL.md"), "---\nname: [private-frontmatter]\n---\n")
      await fs.writeFile(path.join(system, "ref.txt"), managed)
      await fs.writeFile(path.join(system, "opencode.json"), JSON.stringify({ skills: ["{file:ref.txt}"] }))
      await fs.writeFile(
        path.join(plugin, "index.ts"),
        `export default {
          id: "broken-skill-plugin",
          async setup(ctx) {
            await ctx.skill.transform(() => { throw new Error("private-plugin-error") })
          }
        }`,
      )
      await fs.writeFile(
        path.join(project, "opencode.json"),
        JSON.stringify({
          skills: ["./skills", "{env:OPENCODE_TEST_SKILL_HOME}/missing", remote, pem, "Bearer private-auth"],
          plugins: [{ package: plugin, options: { arbitrary: "private-plugin-option" } }],
        }),
      )
    })
    const server = yield* serveRoutes(
      {
        database: { path: ":memory:" },
        config: { directory: global },
        fs: { filewatcher: false },
        models: { fetch: false },
        fetch: async () => Response.json({ skills: [] }),
      },
      [Config.node.replace(Config.configured({ system }))],
    )
    yield* withEnv({ OPENCODE_TEST_SKILL_HOME: project }, () => server.pluginsLoaded(project))
    const url = new URL("/api/skill", "http://opencode.local")
    url.searchParams.set("location[directory]", project)
    const response = yield* Effect.promise(() => server.fetch(url))

    expect(response.status).toBe(200)
    const body: unknown = yield* Effect.promise(() => response.json())
    if (!isRecord(body) || !Array.isArray(body["data"])) throw new Error("Expected a skill list response")
    expect(body["data"].some((skill) => isRecord(skill) && skill["name"] === "demo")).toBeTrue()

    const diagnostic = new URL("/api/experimental/skill/discovery", url)
    diagnostic.search = url.search
    const discovered = yield* Effect.promise(() => server.fetch(diagnostic))
    expect(discovered.status).toBe(200)
    const report = yield* Effect.promise(() => discovered.text())
    expect(JSON.parse(report)).toMatchObject({
      location: { directory: project },
      data: {
        sources: expect.arrayContaining([
          { type: "configured", roots: [{ path: source, exists: true }] },
          { type: "configured", roots: [{ path: path.join(project, "missing"), exists: false }] },
          { type: "configured", roots: [{ path: "[redacted]", exists: false }] },
          { type: "configured", roots: [{ path: "[redacted]", exists: true }] },
          { type: "remote", indexStatus: "loaded", roots: [{ path: "[redacted]", exists: false }] },
          { type: "config-directory", roots: [{ path: path.join(project, ".opencode", "skills"), exists: true }] },
          { type: "config-directory", roots: [{ path: path.join(global, "skills"), exists: false }] },
        ]),
        rejected: expect.arrayContaining([
          { path: invalid, reason: "frontmatter" },
          { reason: "frontmatter" },
          { path: displaced, reason: "duplicate-id" },
        ]),
        plugins: expect.arrayContaining([
          { id: "opencode.config.skill", status: "active" },
          { id: "opencode.skill", status: "active" },
          { id: "broken-skill-plugin", status: "failed" },
        ]),
      },
    })
    expect(report).not.toContain("private-")
    const config = new URL("/api/config", url)
    config.search = url.search
    const configuration = yield* Effect.promise(() => server.fetch(config))
    expect(configuration.status).toBe(200)
    const configBody = yield* Effect.promise(() => configuration.text())
    for (const secret of ["private-url-token", "private-pem", "private-auth", "private-managed-secret"]) {
      expect(configBody).not.toContain(secret)
    }

    const file = (id: string, name: string) => {
      const url = new URL(`/api/experimental/skill/${id}/file/${name}`, "http://opencode.local")
      url.searchParams.set("location[directory]", project)
      return Effect.promise(() => server.fetch(url))
    }
    const found = yield* file("demo", "SKILL.md")
    expect(found.status).toBe(200)
    expect(yield* Effect.promise(() => found.text())).toBe("body\n")
    const missingFile = yield* file("demo", "other.md")
    expect(missingFile.status).toBe(404)
    expect(yield* Effect.promise(() => missingFile.json())).toMatchObject({ _tag: "FileNotFoundError" })
    const unsafe = yield* file("demo", "..%2Fsecret")
    expect(unsafe.status).toBe(404)
    expect(yield* Effect.promise(() => unsafe.json())).toMatchObject({ _tag: "FileNotFoundError" })
    // The router itself refuses a path that isn't valid percent-encoding.
    expect((yield* file("demo", "%ZZ")).status).toBe(404)
    const missingSkill = yield* file("missing", "SKILL.md")
    expect(missingSkill.status).toBe(404)
    expect(yield* Effect.promise(() => missingSkill.json())).toMatchObject({ _tag: "SkillNotFoundError" })
  }),
)

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
