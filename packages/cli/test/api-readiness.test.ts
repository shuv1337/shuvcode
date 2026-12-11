import { expect, test } from "bun:test"
import path from "node:path"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { isolatedEnv } from "./fixture/environment"

test.each(["skill", "agent"])("the first standalone api call finds the configured %s", async (kind) => {
  await using root = await tmpdir()
  const workspace = path.join(root.path, "workspace")
  await Bun.write(
    path.join(workspace, "opencode.json"),
    JSON.stringify({
      skills: ["./staged"],
      agents: { probe: { description: "Configured agent", mode: "subagent" } },
    }),
  )
  await Bun.write(
    path.join(workspace, "staged", "probe", "SKILL.md"),
    "---\nname: probe\ndescription: Configured skill\n---\nProbe instructions\n",
  )
  // Standalone self-spawns the source CLI from cwd, where Bun looks for its JSX preload.
  await Bun.write(
    path.join(root.path, "bunfig.toml"),
    `preload = [${JSON.stringify(Bun.resolveSync("@opentui/solid/preload", import.meta.dir))}]\n`,
  )
  const args =
    kind === "skill"
      ? ["skill.list", "--param", `location[directory]=${workspace}`]
      : ["GET", "/api/agent/probe", "--header", `x-opencode-directory:${encodeURIComponent(workspace)}`]
  const child = Bun.spawn(
    [process.execPath, "run", path.join(import.meta.dir, "../src/index.ts"), "api", ...args, "--standalone"],
    {
      cwd: root.path,
      env: isolatedEnv(root.path, {
        OPENCODE_DISABLE_PROJECT_CONFIG: undefined,
        OPENCODE_DISABLE_FFF: "true",
      }),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    },
  )
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  expect(stderr).toBe("")
  expect(code).toBe(0)
  const result = JSON.parse(stdout)
  expect(result.location.directory).toBe(workspace)
  if (kind === "skill") {
    expect(result.data).toContainEqual(expect.objectContaining({ id: "probe", description: "Configured skill" }))
  } else {
    expect(result.data).toMatchObject({ id: "probe", description: "Configured agent" })
  }
})
