import { describe, expect, test } from "bun:test"
import { classifyConflict, hasUpstreamBrand, manifestVersion, parseWeaveWarnings } from "./sync-preflight"

describe("sync preflight", () => {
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
    ['"provider.connect.opencode.name": "OpenCode",', false],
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
  })
})
