import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import {
  brandViolations,
  catalogViolations,
  classifyConflict,
  desktopBoundary,
  desktopReleaseWired,
  hasUpstreamBrand,
  invariantViolations,
  manifestVersion,
  parseWeaveWarnings,
  pinnedTarget,
  resolveIdentityHunks,
  signingBoundaryWired,
  signingScripts,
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
  test("the Rune boundary must exist and pass in the desktop workspace", async () => {
    const temporary = fileURLToPath(new URL("../tmp/", import.meta.url))
    mkdirSync(temporary, { recursive: true })
    const cwd = mkdtempSync(join(temporary, "sync-rune-"))
    try {
      const path = join(cwd, "packages/desktop/scripts/guardrails/fork-boundary.mjs")
      expect((await desktopBoundary(cwd))[0]).toContain("missing fork boundary")
      await Bun.write(path, 'console.error("identity mismatch"); process.exit(1)')
      expect((await desktopBoundary(cwd))[0]).toContain("identity mismatch")
      await Bun.write(path, 'if (!process.cwd().endsWith("desktop")) process.exit(1)')
      expect(await desktopBoundary(cwd)).toEqual([])
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })

  test("stable releases require fork Desktop packaging and staging", async () => {
    const text = await Bun.file(new URL("../.github/workflows/desktop.yml", import.meta.url)).text()
    const publish = await Bun.file(new URL("../.github/workflows/publish.yml", import.meta.url)).text()
    expect(desktopReleaseWired(text, publish)).toBe(true)
    for (const target of ["linux-x64", "linux-arm64", "windows-x64"]) {
      expect(desktopReleaseWired(text.replace(`target: ${target}`, "target: removed"), publish)).toBe(false)
    }
    for (const changed of [
      text.replace("shuvcode-desktop-darwin-arm64", "other"),
      text.replace("build-darwin-release:", "other:"),
      text.replace("needs: [build-desktop]", "needs: [plan]"),
      text.replace("--targets=linux-x64,linux-arm64,windows-x64", "--targets=linux-x64"),
      text.replace("desktop-macos.sh --nomac", "other.sh --nomac"),
    ]) {
      expect(desktopReleaseWired(changed, publish)).toBe(false)
    }
    expect(desktopReleaseWired(text.replace("win-desktop-stage-x64", "shuvcode-desktop-stage-x64"), publish)).toBe(
      false,
    )
    expect(desktopReleaseWired(text.replace("package.ps1", "package.cmd"), publish)).toBe(false)
    expect(desktopReleaseWired(text.replaceAll("shuv1337/shuvcode", "anomalyco/opencode"), publish)).toBe(false)
    expect(desktopReleaseWired(text.replace("--target=", "--unused="), publish)).toBe(false)
    const prOnly = text.replace("needs.plan.outputs.enabled == 'true'", "github.event_name == 'pull_request'")
    expect(desktopReleaseWired(prOnly, publish)).toBe(false)
    expect(desktopReleaseWired(text, publish.replace("    secrets: inherit\n", ""))).toBe(false)
    expect(desktopReleaseWired(text, publish.replace("refs/heads/integration-v2", "refs/heads/dev"))).toBe(false)
    expect(desktopReleaseWired(text, publish.replace("default: true", "default: false"))).toBe(false)
    expect(desktopReleaseWired(text, publish.replace("- build-desktop", ""))).toBe(false)
    expect(desktopReleaseWired(text, publish.replace("--verify=", "--unused="))).toBe(false)
    expect(desktopReleaseWired(text, publish.replace(/--verify=.*/, "$& --targets=linux-x64"))).toBe(false)
    expect(desktopReleaseWired(text, publish.replace(/(  publish:[\s\S]+?)--verify=/, "$1--unused="))).toBe(false)
  })

  test("only manual, fork-guarded jobs can sign releases", async () => {
    const [desktop, smoke, publish] = await Promise.all(
      ["desktop", "windows-signing-smoke", "publish"].map((name) =>
        Bun.file(new URL(`../.github/workflows/${name}.yml`, import.meta.url)).text(),
      ),
    )
    const signer = await signingScripts()
    expect(signingBoundaryWired(desktop, smoke, publish, signer)).toBe(true)
    for (const key of ["inner", "setup"] as const) {
      const late = `${signer[key].replace("Clear-SigningSession", "")}\nClear-SigningSession\n`
      expect(signingBoundaryWired(desktop, smoke, publish, { ...signer, [key]: late })).toBe(false)
    }
    for (const key of ["cli", "inner", "setup"] as const) {
      for (const changed of [
        signer[key].replace("-RequiredVersion 0.5.8", ""),
        `Install-Module TrustedSigning\n${signer[key]}`,
      ]) {
        expect(signingBoundaryWired(desktop, smoke, publish, { ...signer, [key]: changed })).toBe(false)
      }
    }
    for (const job of ["sign-desktop-windows-inner", "sign-desktop-windows-setup", "pack-desktop-windows-setup"]) {
      const start = publish.indexOf(`\n  ${job}:`)
      const section = publish.slice(start)
      const changes = job.startsWith("pack-")
        ? [
            section.replace("    permissions:", "    environment: fork-release\n    permissions:"),
            section.replace("contents: read", "contents: read\n      id-token: write"),
            section.replace("    steps:", "    steps:\n      - run: echo '${{ secrets.KEY }}'"),
          ]
        : [
            section.replace("environment: fork-release", "environment: other"),
            section.replace("id-token: write", "id-token: none"),
            section.replace("- *trusted-signing", "- run: echo unverified"),
            section.replace("- *signing-token", "- run: cargo build"),
            section.replace("- *signing-token", "- run: bun install"),
          ]
      for (const changed of [
        ...changes,
        section.replace("windows-2025", "ubuntu-latest"),
        section.replace("refs/heads/integration-v2", "refs/heads/dev"),
        section.replace("needs: [build-desktop", "needs: [build-cli"),
      ]) {
        expect(signingBoundaryWired(desktop, smoke, publish.slice(0, start) + changed, signer)).toBe(false)
      }
    }
    for (const changed of [
      desktop
        .replace("        env:\n          NOMAC_API_KEY:", "        env: &nomac-env\n          NOMAC_API_KEY:")
        .replace("  verify-desktop:", "  verify-desktop:\n    env: *nomac-env"),
      desktop.replace("refs/heads/integration-v2", "refs/heads/dev"),
      desktop.replace("github.event_name == 'workflow_dispatch' ||", "github.event_name == 'pull_request' ||"),
      desktop.replace("environment: fork-release", "environment: other"),
      desktop.replace("secrets.NOMAC_API_KEY", "secrets.OTHER"),
      desktop.replace("${NOMAC_API_KEY:-}", "nonempty"),
      desktop.replace("--pull desktop-staged", "--pull other"),
      desktop.replace("--timeout 2400", "--timeout 3000"),
      desktop.replace("desktop-macos.sh --nomac", "desktop-macos.sh"),
      desktop.replace("NOMAC_NO_AUTO_UPDATE:", "OTHER: ${{ secrets.OTHER }}\n          NOMAC_NO_AUTO_UPDATE:"),
      desktop.replace("  verify-desktop:", "  verify-desktop:\n    environment: fork-release"),
      desktop.replace("ref: ${{ github.sha }}", "ref: main"),
    ]) {
      expect(signingBoundaryWired(changed, smoke, publish, signer)).toBe(false)
    }
    for (const line of [
      "environment: fork-release",
      "secrets: inherit",
      "env: { KEY: '${{ secrets.CSC_LINK }}' }",
      "permissions: { id-token: write }",
    ]) {
      const changed = desktop.replace("  plan:", `  plan:\n    ${line}`)
      expect(signingBoundaryWired(changed, smoke, publish, signer)).toBe(false)
    }
    for (const changed of [
      smoke.replace("workflow_dispatch:", "workflow_dispatch:\n  pull_request:"),
      smoke.replace("fork-release", "other"),
      smoke.replace("shuv1337/shuvcode", "anomalyco/opencode"),
      smoke.replace("refs/heads/integration-v2", "refs/heads/dev"),
      smoke.replace("id-token: write", "id-token: none"),
      smoke.replace("contents: read", "contents: write"),
      smoke.replace("      contents: read", "      contents: write"),
      smoke.replace("-RequiredVersion 0.5.8", ""),
      smoke.replace("Import-Module TrustedSigning -RequiredVersion 0.5.8", "Import-Module TrustedSigning"),
      smoke.replace("Test-FileCatalog", "Write-Output"),
      smoke.replace("$signature.Status -ne 'Valid'", "$false"),
      smoke.replace("CN=Microsoft Corporation", "CN=Other"),
      smoke.replace("    steps:", "    steps:\n      - uses: azure/login@v3"),
    ]) {
      expect(signingBoundaryWired(desktop, changed, publish, signer)).toBe(false)
    }
    for (const changed of [
      publish.replace("workflow_dispatch:", "push:\n  workflow_dispatch:"),
      publish.replace("contents: read", "contents: write"),
      publish.replace("contents: read", "contents: read\n  id-token: write"),
      publish.replace("windows-2025", "ubuntu-latest"),
      publish.replace("fork-release", "other"),
      publish.replace("id-token: write", "id-token: none"),
      publish.replace("[build-cli, build-node-cli]", "[build-cli]"),
      publish.replace(/(  sign-cli-windows:[\s\S]+?)refs\/heads\/integration-v2/, "$1refs/heads/dev"),
      publish.replace("macos-15", "macos-14"),
      publish.replace("ubuntu-24.04", "macos-15"),
      publish.replace("needs.check-macos-signing.outputs.signed == 'true'", "true"),
      publish.replace("vars.APPLE_SIGNING_RELEASE_ENABLED", "secrets.OTHER"),
      publish.replace("[build-desktop]", "[build-cli]"),
      publish.replace(/(  sign-desktop-macos:[\s\S]+?)contents: read/, "$1contents: read\n      id-token: write"),
      publish.replace("- sign-cli-windows", "- test"),
      publish.replace(/(  publish:[\s\S]+?)- sign-desktop-macos/, "$1- test"),
      publish.replace("persist-credentials: false", "persist-credentials: true"),
      publish.replace(/(  sign-desktop-macos:[\s\S]+?)persist-credentials: false/, "$1"),
      publish.replace("  build-cli:", "  build-cli:\n    environment: fork-release"),
      publish.replace("  publish:", "  publish:\n    environment: { name: fork-release }"),
      publish.replace("-RequiredVersion 0.5.8", ""),
      publish.replace("$validation.Status -ne 'Valid'", "$false"),
      publish.replaceAll("needs.stage-npm.result == 'success'", "true"),
      publish.replace("needs.smoke-npm.result == 'success'", "true"),
      publish.replace("name: shuvcode-desktop-windows-x64", "pattern: shuvcode-desktop-*"),
      publish.replace(/azure\/login@[0-9a-f]+/, "azure/login@v3"),
      publish.replace("Assert-Checksum", "Write-Output"),
      publish.replace("-Payload", "-Other"),
      publish.replace("&& needs.sign-desktop-windows-inner.outputs.signed == 'false'", "&& always()"),
      publish.replace("- *download-signed-windows", "- *download-unsigned-windows"),
      publish.replace("$gate -cne 'true'", "$gate -ne 'true'"),
    ]) {
      expect(signingBoundaryWired(desktop, smoke, changed, signer)).toBe(false)
    }
    for (const job of ["stage-npm", "publish"]) {
      const start = publish.indexOf(`\n  ${job}:`)
      const section = publish.slice(start)
      for (const changed of [
        section.replace("!failure()", "always() || !failure()"),
        section.replace("needs.build-cli.result == 'success'", "true"),
        section.replace("needs.sign-cli-windows.result == 'success'", "true"),
        section.replace("needs.sign-desktop-macos.result == 'success'", "true"),
        section.replace("needs.sign-desktop-macos.result == 'skipped'", "true"),
        section.replace("needs.check-macos-signing.result == 'success'", "true"),
        section.replace("needs.sign-cli-windows.outputs.signed == 'false'", "true"),
        section.replace("needs.check-macos-signing.outputs.signed == 'true'", "true"),
        section.replace("- sign-desktop-windows-inner", "- test"),
        section.replace("- pack-desktop-windows-setup", "- test"),
        section.replace("- sign-desktop-windows-setup", "- test"),
        section.replace("needs.sign-desktop-windows-inner.result == 'success'", "true"),
        section.replace("needs.sign-desktop-windows-inner.outputs.signed == 'false'", "true"),
        section.replace("needs.pack-desktop-windows-setup.result == 'success'", "true"),
        section.replace("needs.sign-desktop-windows-setup.result == 'success'", "true"),
        section.replace("needs.sign-desktop-windows-setup.outputs.signed == 'true'", "true"),
        section.replace(
          "needs.build-desktop.outputs.enabled == 'false'",
          "needs.build-desktop.outputs.enabled != 'true'",
        ),
        section.replace(
          "&& needs.check-macos-signing.outputs.signed == 'false'",
          "&& needs.check-macos-signing.outputs.signed != 'true'",
        ),
      ]) {
        expect(signingBoundaryWired(desktop, smoke, publish.slice(0, start) + changed, signer)).toBe(false)
      }
    }
  })

  test("macOS signing validates credentials without accessing a keychain", () => {
    const temporary = fileURLToPath(new URL("../tmp/", import.meta.url))
    mkdirSync(temporary, { recursive: true })
    const script = fileURLToPath(new URL("../.github/scripts/sign-desktop-macos.sh", import.meta.url))
    const env = {
      CSC_LINK: Buffer.from("fixture").toString("base64"),
      CSC_KEY_PASSWORD: "fixture",
      APPLE_API_KEY: ["BEGIN", "END"].map((part) => `-----${part} PRIVATE KEY-----`).join("\nfixture\n"),
      APPLE_API_KEY_ID: "fixture",
      APPLE_API_ISSUER: "fixture",
      APPLE_TEAM_ID: "AB12345678",
      OPENCODE_VERSION: "2.0.3-shuv.1",
    }
    const check = (override: Partial<typeof env>) =>
      Bun.spawnSync(["bash", script, "--check-env-only"], {
        env: { PATH: process.env.PATH, TMPDIR: temporary, ...env, ...override },
      })
    for (const key of Object.keys(env)) {
      const result = check({ [key]: "" })
      expect(result.exitCode).not.toBe(0)
      expect(result.stderr.toString()).toContain(key)
    }
    expect(check({ APPLE_TEAM_ID: "ab12345678" }).exitCode).not.toBe(0)
    expect(check({ CSC_LINK: "!!!" }).exitCode).not.toBe(0)
    expect(check({ CSC_LINK: "data:application/x-pkcs12;base64, " }).exitCode).not.toBe(0)
    expect(check({ APPLE_API_KEY: Buffer.from("wrong header").toString("base64") }).exitCode).not.toBe(0)
    expect(check({}).exitCode).toBe(0)
    expect(check({ APPLE_API_KEY: ` \n\t ${env.APPLE_API_KEY}` }).exitCode).toBe(0)
    expect(
      check({
        CSC_LINK: `data:application/x-pkcs12;base64,\n${env.CSC_LINK} `,
        APPLE_API_KEY: Buffer.from(env.APPLE_API_KEY).toString("base64"),
      }).exitCode,
    ).toBe(0)
  })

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
    ["packages/desktop/apps/installer/src/main.rs", "rebrand/deep-links"],
    ["packages/cli/src/commands/handlers/auth/login.ts", "hidden-provider"],
    ["packages/schema/src/config/flag.ts", "flags"],
    ["packages/server/src/handlers/session.ts", "server-handler"],
    ["packages/core/src/session/execution/restart.ts", "session-core"],
    ["packages/core/test/tool-registry.test.ts", "tool-runtime"],
    ["packages/core/src/config/normalize.ts", "config"],
    ["packages/desktop/docs/overview.md", "tests/docs/labs"],
    ["packages/ui/src/i18n/en.ts", "locales"],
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
    ["fetch(`opencode:///api/session/${sessionID}`)", false],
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
    const path = "packages/ui/src/i18n/en.ts"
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
    const path = "packages/ui/src/i18n/en.ts"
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
  ["packages/tui/src/component/dialog-go-upsell.tsx", ".filter((item) => !isHiddenProvider(item.providerID))", ""],
  ["packages/tui/src/component/usage.tsx", ".filter((model) => !isHiddenProvider(model.providerID))", ""],
  [
    "packages/tui/src/component/dialog-integration.tsx",
    "    .filter((item) => !isHiddenProvider(item.id))",
    "    // .filter((item) => !isHiddenProvider(item.id))",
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
  ["wrapped approved receiver", "props\n.providers()", 0],
  ["sibling raw list", "[props.providers(), data.location.provider.list(ref)]", 1],
  ["comment imitating approved receiver", "/* props.providers( */ data.location.provider.list(ref)", 1],
])("checks exemptions against each catalog expression: %s", (_label, text, findings) => {
  expect(catalogViolations("packages/tui/src/mini/footer.view.tsx", text)).toHaveLength(findings)
})

test.each([
  [
    "packages/tui/src/routes/session/index.tsx",
    "const model = createMemo(() => subagentModelLabel(stringValue(props.input.model), data.location.model.list()))",
    "const everyModel = createMemo(() => data.location.model.list().map(m => m.id))",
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

test("a prompt usage exemption does not also cover another argument in the same call", () => {
  const path = "packages/tui/src/feature-plugins/prompt/footer.tsx"
  const models = "props.context.data.location.model.list(session.location)"
  const approved = `contextUsage(props.context.data.session.message.list(props.sessionID), ${models}, session.revert?.messageID)`
  expect(catalogViolations(path, approved)).toEqual([])
  expect(catalogViolations(path, approved.replace("session.revert?.messageID", models))).toHaveLength(2)
})

test("lookup exemptions preserve spaces in provider IDs", () => {
  const path = "packages/tui/src/component/dialog-go-upsell.tsx"
  const lookup = 'data.location.integration.list(location)?.find((item) => item.id === "opencode")'
  expect(catalogViolations(path, lookup)).toEqual([])
  expect(catalogViolations(path, lookup.replace("opencode", "open code"))).toHaveLength(1)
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
  ["packages/core/src/identity.ts", "provider.identity && !isHiddenProvider(id)", "provider.identity"],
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
