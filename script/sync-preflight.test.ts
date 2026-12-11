import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import {
  brandViolations,
  catalogViolations,
  classifyConflict,
  hasUpstreamBrand,
  invariantViolations,
  manifestVersion,
  parseWeaveWarnings,
  pinnedTarget,
  resolveIdentityHunks,
} from "./sync-preflight"

function fixtureGit(cwd: string) {
  return (...args: string[]) => {
    const result = Bun.spawnSync(
      [
        "git",
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.test",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "tag.gpgsign=false",
        ...args,
      ],
      { cwd },
    )
    if (result.exitCode) throw new Error(result.stderr.toString())
    return result.stdout.toString().trim()
  }
}

describe("sync preflight", () => {
  test("resolves the exact private tag by name or full ref", () => {
    const temporary = fileURLToPath(new URL("../tmp/", import.meta.url))
    mkdirSync(temporary, { recursive: true })
    const cwd = mkdtempSync(join(temporary, "sync-preflight-target-"))
    const git = fixtureGit(cwd)
    const namespace = "refs/sync-preflight/upstream-tags"
    const targetRef = `${namespace}/v1.0.0`
    try {
      git("init")
      git("commit", "--allow-empty", "-m", "pinned release")
      const target = git("rev-parse", "HEAD")
      git("tag", "-a", "upstream-release", "-m", "pinned release")
      git("update-ref", targetRef, "refs/tags/upstream-release")
      git("commit", "--allow-empty", "-m", "newer release")
      git("update-ref", `${namespace}/v2.0.0`, "HEAD")
      git("tag", "v1.0.0")
      git("tag", "local-only")
      git("update-ref", `${namespace}/non-commit`, "HEAD^{tree}")

      expect(pinnedTarget("v1.0.0", cwd)).toEqual({ targetRef, target })
      expect(pinnedTarget(targetRef, cwd)).toEqual({ targetRef, target })
      for (const input of ["local-only", "missing", `${targetRef}~1`, "non-commit"]) {
        expect(() => pinnedTarget(input, cwd)).toThrow(`--target "${input}" must name an already-fetched tag`)
      }
      expect(() => pinnedTarget("missing", cwd)).toThrow(
        `git fetch --no-tags upstream '+refs/tags/missing:${namespace}/missing'`,
      )
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })

  test("--target fetches origin but skips upstream before checking the fork base", async () => {
    const temporary = fileURLToPath(new URL("../tmp/", import.meta.url))
    mkdirSync(temporary, { recursive: true })
    const cwd = mkdtempSync(join(temporary, "sync-preflight-preview-"))
    const git = fixtureGit(cwd)
    try {
      git("init", "-b", "fork-fixture")
      git("commit", "--allow-empty", "-m", "pinned release")
      git("update-ref", "refs/sync-preflight/upstream-tags/v1.0.0", "HEAD")
      git("clone", "--bare", "--no-tags", ".", "origin.git")
      git("remote", "add", "origin", "./origin.git")
      const script = join(cwd, "script", "sync-preflight.ts")
      await Bun.write(script, Bun.file(new URL("./sync-preflight.ts", import.meta.url)))

      const result = Bun.spawnSync([process.execPath, script, "--target", "v1.0.0"], { cwd })

      expect(result.stderr.toString()).toContain(
        "git rev-parse --verify --end-of-options origin/integration-v2^{commit}",
      )
      expect(result.exitCode).toBe(1)
      expect(git("rev-parse", "--verify", "refs/remotes/origin/fork-fixture")).toBe(git("rev-parse", "HEAD"))
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })

  test.each(["--apply", "--gate"])("rejects --target with %s", (mode) => {
    const script = fileURLToPath(new URL("./sync-preflight.ts", import.meta.url))
    const result = Bun.spawnSync([process.execPath, script, "--target", "v1.0.0", mode])
    expect(result.stderr.toString()).toContain("--target is only for preview")
    expect(result.exitCode).toBe(1)
  })

  test.each([
    ["packages/core/src/database/migration.gen.ts", "migrations"],
    ["packages/app/src/shell/deep-links/machine.test.ts", "rebrand/deep-links"],
    ["packages/cli/src/commands/handlers/auth/login.ts", "hidden-provider"],
    ["packages/schema/src/config/flag.ts", "flags"],
    ["packages/server/src/handlers/session.ts", "server-handler"],
    ["packages/core/src/session/execution/restart.ts", "session-core"],
    ["packages/core/test/tool-registry.test.ts", "tool-runtime"],
    ["packages/core/src/config/normalize.ts", "config"],
    ["packages/session-ui/src/timeline-next/lab/user-command.lab.tsx", "tests/docs/labs"],
    ["packages/gui-plugins/src/ssh/i18n/en.ts", "locales"],
    ["packages/client/src/effect/api/api.ts", "generated"],
    ["bun.lock", "other"],
  ])("buckets %s as %s", (path, bucket) => {
    expect(classifyConflict(path)).toBe(bucket)
  })

  test("takes the incoming workspace version without replacing the merged manifest", () => {
    const current = { name: "@opencode/core", version: "2.4.3", dependencies: { fork: "workspace:*" } }
    expect(manifestVersion("packages/core/package.json", current, { version: "2.4.4" }, {})).toEqual({
      ...current,
      version: "2.4.4",
    })
    expect(manifestVersion("packages/core/package.json", current, {}, {}).version).toBeUndefined()
  })

  test("preserves the CLI package identity from the fork merge parent", () => {
    const current = { name: "@opencode/cli", version: "2.4.4", scripts: { start: "bun src/index.ts" } }
    const fork = { name: "shuvcode", version: "2.4.3-shuv.2", bin: { shuvcode: "./bin/shuvcode.mjs" } }
    expect(manifestVersion("packages/cli/package.json", current, current, fork)).toEqual({ ...current, ...fork })
    expect(() => manifestVersion("packages/cli/package.json", current, current, current)).toThrow("fork version")
  })

  test.each([
    ["Sign in to OpenCode Go, OpenCode Console, OpenCode Free or OpenCode Zen.", false],
    ["Read https://opencode.ai/docs/ or edit opencode.jsonc in .opencode/", false],
    ["Open OpenCode to sign in to OpenCode Go.", true],
    ["OpenCode uses this configuration file.", true],
    ["Welcome to Opencode Desktop: https://opencode.ai/docs/", true],
    ['"settings.about.product": "OpenCode",', true],
    ["Choose OpenCode ConsolePlus.", true],
  ])("checks brand copy in %s", (line, flagged) => {
    expect(hasUpstreamBrand(line)).toBe(flagged)
  })

  test("extracts structured weave warnings from interleaved diagnostics", () => {
    const sibling = {
      kind: "sibling_co_change",
      file: "packages/core/src/session/projector.ts",
      message: "both sides changed siblings",
      evidence: { ours_added: ["a"], theirs_added: ["b"] },
    }
    const duplicate = {
      kind: "conflict_frame_duplicate",
      file: "packages/core/src/config.ts",
      message: "duplicate export",
    }
    expect(
      parseWeaveWarnings(
        `weave: merge driver logs\r\nweave-warning: ${JSON.stringify(sibling)}\r\nweave: unrelated\nweave-warning: ${JSON.stringify(duplicate)}\n`,
      ),
    ).toEqual([sibling, duplicate])
    expect(parseWeaveWarnings("weave: no conflicts\n")).toEqual([])
    expect(parseWeaveWarnings(`weave-warning: invalid\nweave-warning: ${JSON.stringify(sibling)}\n`)).toEqual([
      { kind: "unparsed warning", file: "", message: "weave-warning: invalid" },
      sibling,
    ])
  })

  test("only checks translation values, with provider and exact-copy exceptions", () => {
    const path = "packages/app/src/runtime/i18n/en.ts"
    const text = `export const labels = {
      "provider.connect.opencode.name": "OpenCode",
      "command.provider.connect.description": "Sign in to OpenCode or connect another model provider",
      "provider.connect.console.start.title": "Connect OpenCode",
      "provider.connect.console.start.signIn": "Sign in with OpenCode",
      "provider.connect.console.key.label": "OpenCode API key",
      "provider.connect.console.start.description":
        "Use your Go subscription, your Console workspace's models, or OpenCode's free models.",
      "dialog.model.unpaid.freeModels.title": "Free models provided by OpenCode",
      "legacy.OpenCode.key": "Shuvcode",
      "legacy.Other.key": "OpenCode",
      "dialog.model.unpaid.freeModels.title": "Free models provided by OpenCode Desktop",
    }`
    expect(brandViolations(path, text)).toEqual([11, 12])
    expect(brandViolations(".opencode/skills/dev/SKILL.md", "Use OpenCode to run these repo tests.")).toEqual([])
    expect(brandViolations("packages/core/src/plugin/skill/demo/SKILL.md", "Open OpenCode.")).toEqual([1])
  })

  test("checks fork-owned provider connect copy across the added part of a multiline value", () => {
    const path = "packages/app/src/runtime/i18n/en.ts"
    const copy = 'export const labels = { "provider.connect.apiKey.description": `OpenCode\nneeds your key.` }'
    expect(brandViolations(path, copy)).toEqual([1])
    expect(brandViolations(path, copy, new Set([2]))).toEqual([2])
    expect(brandViolations(path, copy, new Set([3]))).toEqual([])
    expect(brandViolations(path, copy.replace("OpenCode", "Shuvcode"))).toEqual([])
  })

  const cli = "packages/cli/package.json"
  const version = '  "version": "2.4.3",\n'
  const newer = '  "version": "2.4.4",\n'
  const hunk = (ours: string, theirs: string, base = "") =>
    `<<<<<<< HEAD\n${ours}${base ? `||||||| base\n${base}` : ""}=======\n${theirs}>>>>>>> upstream\n`

  test.each([false, true])("resolves version-only hunks (diff3: %s)", (diff3) => {
    expect(
      resolveIdentityHunks("packages/core/package.json", hunk(version, newer, diff3 ? '  "version": "2.4.2",\n' : "")),
    ).toBe(version)
  })

  test("resolves CLI name/bin hunks without consuming mixed dependency hunks", () => {
    const fork = '  "name": "shuvcode",\n  "bin": {\n    "shuvcode": "./bin/shuvcode.mjs"\n  },\n'
    const upstream = '  "name": "opencode",\n  "bin": {\n    "opencode": "./bin/opencode"\n  },\n'
    expect(resolveIdentityHunks(cli, hunk(fork, upstream))).toBe(fork)
    const binEntry = hunk('    "shuvcode": "./bin/shuvcode.mjs"\n', '    "opencode": "./bin/opencode"\n')
    expect(resolveIdentityHunks(cli, `{\n  "bin": {\n${binEntry}  }\n}`)).toContain(
      '    "shuvcode": "./bin/shuvcode.mjs"\n',
    )
    const mixed = hunk(`${version}  "dependencies": {\n    "opencode": "1.0.0"\n  },\n`, newer)
    expect(resolveIdentityHunks(cli, mixed)).toBe(mixed)
    const nested = `{\n  "bin": {},\n  "dependencies": {\n${binEntry}  }\n}`
    expect(resolveIdentityHunks(cli, nested)).toBe(nested)
  })
})

const catalogMutations = [
  [
    "packages/cli/src/acp/catalog.ts",
    "modelResult.data.filter((model) => model.enabled && !isHiddenProvider(model.providerID))",
    "modelResult.data.filter((model) => model.enabled)",
  ],
  ["packages/tui/src/context/local.tsx", "?.filter((provider) => !isHiddenProvider(provider.id))", ""],
  ["packages/tui/src/component/dialog-model.tsx", ".filter((model) => !isHiddenProvider(model.providerID))", ""],
  ["packages/tui/src/component/usage.tsx", ".filter((model) => !isHiddenProvider(model.providerID))", ""],
  [
    "packages/tui/src/component/dialog-integration.tsx",
    "!isHiddenProvider(provider.id) &&",
    "// !isHiddenProvider(provider.id) &&",
  ],
  [
    "packages/tui/src/component/dialog-integration.tsx",
    "    .filter((item) => !isHiddenProvider(item.id))",
    "    // .filter((item) => !isHiddenProvider(item.id))",
  ],
  [
    "packages/app/src/providers/catalog/order.ts",
    "return items.filter((item) => !isHiddenProvider(item.id))",
    "return items // !isHiddenProvider(item.id)",
  ],
  [
    "packages/tui/src/util/connected-provider.ts",
    "  const providers = new Set(input.providers.map((provider) => provider.id).filter((id) => !isHiddenProvider(id)))",
    "  const providers = new Set(input.providers.map((provider) => provider.id)) // !isHiddenProvider(id)",
  ],
] as const

test.each(catalogMutations)("rejects an unguarded catalog mutation in %s (%s)", async (path, before, after) => {
  const source = await Bun.file(new URL(`../${path}`, import.meta.url)).text()
  expect(source).toContain(before)
  expect(catalogViolations(path, source)).toEqual([])
  expect(catalogViolations(path, source.replace(before, after))).toEqual([expect.stringContaining("isHiddenProvider")])
})

test("a catalog guard must belong to the list's chain or binding", () => {
  const path = "packages/tui/src/example.ts"
  const guard = "const shown = (data.provider.list() ?? []).filter((item) => !isHiddenProvider(item.id))"
  const stolen = `function show(data) {
    ${guard}
    // !isHiddenProvider(item.id)
    return [shown, data.model.list()]
  }`
  expect(catalogViolations(path, stolen)).toEqual([expect.stringContaining("4:")])
  expect(
    catalogViolations(
      path,
      "const shown = [data.provider.list().filter(item => !isHiddenProvider(item.id)), data.model.list()]",
    ),
  ).toEqual([expect.stringContaining("1:")])
  expect(
    catalogViolations(path, `const shown = data.provider.list()?.data.filter(item => !isHiddenProvider(item.id))`),
  ).toEqual([])
  expect(
    catalogViolations(path, "const items = data.provider.list(ref).map(p => p.id).filter(id => !isHiddenProvider(id))"),
  ).toEqual([])
  expect(
    catalogViolations(
      path,
      `function show(data) {
    const items = await data.provider.list()
    return items.data.filter(item => !isHiddenProvider(item.id))
  }`,
    ),
  ).toEqual([])
})

test.each([
  ["wrapped approved receiver", "local.model\n.list()", 0],
  ["sibling raw list", "[local.model.list(), data.location.provider.list(ref)]", 1],
  ["comment imitating approved receiver", "/* local.model.list( */ data.location.provider.list(ref)", 1],
])("checks exemptions against each catalog expression: %s", (_label, text, findings) => {
  expect(catalogViolations("packages/app/src/providers/models/manage.tsx", text)).toHaveLength(findings)
})

test.each([
  [
    "packages/tui/src/routes/session/index.tsx",
    "const model = createMemo(() => subagentModelLabel(stringValue(props.input.model), data.location.model.list()))",
    "const everyModel = createMemo(() => data.location.model.list().map(m => m.id))",
  ],
  [
    "packages/gui-plugins/src/context/catalog.ts",
    "const providers = session.server.data.location.provider.list(ref)",
    "const shown = session.server.data.location.provider.list(ref)?.map(p => p.name)",
  ],
  [
    "packages/gui-plugins/src/btw/panel.tsx",
    "const models = props.session.server.data.location.model.list(ref)",
    "const shown = props.session.server.data.location.model.list(ref)?.map(m => m.id)",
  ],
  [
    "packages/tui/src/feature-plugins/sidebar/context.tsx",
    "const usage = contextUsage(msg(), props.context.data.location.model.list(session()?.location), session()?.revert?.messageID)",
    "const shown = props.context.data.location.model.list(session()?.location)?.map(m => m.id)",
  ],
])("scopes non-list exemptions to the approved consumer in %s", (path, approved, added) => {
  expect(catalogViolations(path, approved)).toEqual([])
  expect(catalogViolations(path, `${approved}\n${added}`)).toEqual([expect.stringContaining("2:")])
})

test.each([
  [
    "packages/gui-plugins/src/context/catalog.ts",
    "const providers = session.server.data.location.provider.list(ref)\nconst models = session.server.data.location.model.list(ref)",
    "function shown() { const models = session.server.data.location.model.list(ref) }",
  ],
  [
    "packages/gui-plugins/src/btw/panel.tsx",
    "const models = props.session.server.data.location.model.list(ref)",
    "function shown() { const models = props.session.server.data.location.model.list(ref) }",
  ],
])("a non-list exemption covers one call site in %s", (path, approved, repeated) => {
  expect(catalogViolations(path, approved)).toEqual([])
  expect(catalogViolations(path, `${approved}\n${repeated}`)).toEqual([expect.stringContaining("list needs")])
})

test.each([
  ["packages/gui-plugins/src/context/catalog.ts", "const models = session.server.data.location.model.list(ref)"],
  ["packages/gui-plugins/src/btw/panel.tsx", "const models = props.session.server.data.location.model.list(ref)"],
])("a guarded call does not spend the one-call-site exemption in %s", (path, approved) => {
  const guarded = `function visible() {\n${approved}\nreturn models.filter((model) => !isHiddenProvider(model.providerID))\n}`
  expect(catalogViolations(path, `${guarded}\n${approved}`)).toEqual([])
  expect(catalogViolations(path, `${approved}\n${guarded}`)).toEqual([])
})

test("a prompt usage exemption does not also cover another argument in the same call", () => {
  const path = "packages/tui/src/feature-plugins/prompt/footer.tsx"
  const models = "props.context.data.location.model.list(session.location)"
  const approved = `contextUsage(props.context.data.session.message.list(props.sessionID), ${models}, session.revert?.messageID)`
  expect(catalogViolations(path, approved)).toEqual([])
  expect(catalogViolations(path, approved.replace("session.revert?.messageID", models))).toHaveLength(2)
})

test("lookup exemptions preserve spaces in provider IDs", () => {
  const path = "packages/app/src/providers/models/select-dialog.tsx"
  const lookup = 'data.location.integration.list(location().ref)?.find((integration) => integration.id === "openai")'
  expect(catalogViolations(path, lookup)).toEqual([])
  expect(catalogViolations(path, lookup.replace("openai", "open ai"))).toHaveLength(1)
})

test.each([
  [
    "packages/cli/src/services/service-config.ts",
    'if (channel === "local") return 0x1338',
    'if (channel === "local") return 4096 // if (channel === "local") return 0x1338',
  ],
  [
    "packages/core/src/plugin/provider.ts",
    '].filter((plugin) => plugin.id !== "opencode.provider.claude-agent")',
    '] // ].filter((plugin) => plugin.id !== "opencode.provider.claude-agent")',
  ],
  [
    "packages/core/src/config/plugin/provider.ts",
    "&& !isHiddenProvider(configuredDefault.providerID))",
    ") // && !isHiddenProvider(configuredDefault.providerID))",
  ],
  ["packages/schema/src/config/flag.ts", 'new Set(["mcp_skills"])', 'new Set([]) // new Set(["mcp_skills"])'],
])("rejects commented-out fork invariants in %s", async (path, before, after) => {
  const source = await Bun.file(new URL(`../${path}`, import.meta.url)).text()
  expect(source).toContain(before)
  expect(invariantViolations(path, source)).toEqual([])
  expect(invariantViolations(path, source.replace(before, after))).toHaveLength(1)
})

test.each(["UD", "DU"])("--apply restores the fork's .github after a %s conflict", async (conflict) => {
  const temporary = fileURLToPath(new URL("../tmp/", import.meta.url))
  mkdirSync(temporary, { recursive: true })
  const cwd = mkdtempSync(join(temporary, "sync-preflight-test-"))
  const git = fixtureGit(cwd)
  const workflow = ".github/workflows/check.yml"
  const retained = ".github/workflows/retained.yml"
  const incoming = ".github/workflows/incoming.yml"
  try {
    git("init", "-b", "fork")
    await Bun.write(join(cwd, "package.json"), '{"name":"fixture","private":true}\n')
    await Bun.write(join(cwd, "packages/cli/package.json"), '{"name":"shuvcode","version":"2.4.3-shuv.1"}\n')
    await Bun.write(join(cwd, workflow), "name: shared\n")
    await Bun.write(join(cwd, retained), "name: retained\n")
    const install = Bun.spawnSync([process.execPath, "install", "--lockfile-only"], { cwd })
    expect(install.stderr.toString()).not.toContain("error:")
    expect(install.exitCode).toBe(0)
    git("add", ".")
    git("commit", "-m", "shared")
    git("switch", "-c", "upstream")
    if (conflict === "UD") git("rm", workflow)
    if (conflict === "DU") await Bun.write(join(cwd, workflow), "name: upstream\n")
    await Bun.write(join(cwd, incoming), "name: incoming\n")
    git("add", ".github")
    git("commit", "-m", "upstream changes")
    git("switch", "fork")
    if (conflict === "UD") await Bun.write(join(cwd, workflow), "name: fork\n")
    if (conflict === "DU") git("rm", workflow)
    git("commit", "-am", "fork changes")
    const merge = Bun.spawnSync(
      ["git", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "merge", "--no-commit", "upstream"],
      { cwd },
    )
    expect(merge.stdout.toString()).toContain("CONFLICT (modify/delete)")
    expect(merge.exitCode).toBe(1)
    expect(git("status", "--porcelain")).toContain(`${conflict} ${workflow}`)
    expect(await Bun.file(join(cwd, incoming)).exists()).toBe(true)
    if (conflict === "UD") expect(git("diff", "--name-only", "HEAD")).not.toContain(workflow)
    const applyScript = join(cwd, "script", "sync-preflight.ts")
    await Bun.write(applyScript, Bun.file(new URL("./sync-preflight.ts", import.meta.url)))
    const apply = Bun.spawnSync([process.execPath, applyScript, "--apply", "--since", "HEAD"], { cwd })
    expect(apply.stdout.toString()).toContain(".github/ (restored to the fork merge parent)")
    expect(git("diff", "--name-only", "--diff-filter=U")).toBe("")
    expect(git("diff", "HEAD", "--", ".github")).toBe("")
    expect(git("status", "--porcelain", "--", ".github")).toBe("")
    expect(await Bun.file(join(cwd, incoming)).exists()).toBe(false)
    expect(await Bun.file(join(cwd, workflow)).exists()).toBe(conflict === "UD")
    expect(git("rev-parse", "MERGE_HEAD")).toBe(git("rev-parse", "upstream"))
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})
