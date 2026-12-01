#!/usr/bin/env bun

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { parseArgs } from "node:util"
import type { Node } from "typescript"

const root = join(import.meta.dirname, "..")
const fork = "origin/integration-v2"
const upstreamTags = "refs/sync-preflight/upstream-tags"
const cli = "packages/cli/package.json"
const migrationRegistry = "packages/core/src/database/migration.gen.ts"
const migrations = "packages/core/src/database/migration/"
const versionPattern = /^\d+\.\d+\.\d+-shuv\.\d+$/
const clientOutput = [
  "packages/client/src/promise/generated",
  "packages/client/src/effect/generated",
  "packages/client/src/effect/api",
]
const protocolOutput = ["packages/protocol/openapi.json", "packages/core/src/plugin/skill/opencode"]
const apiSource = /^(?:packages\/protocol\/src\/|packages\/server\/src\/(?:handlers\/|routes|.*http.?api))/i
const brandPaths = [
  ":(glob)packages/app/src/runtime/i18n/*.ts",
  ":(glob)packages/gui-plugins/**/i18n/*.ts",
  ":(glob)packages/core/src/plugin/system-prompt/*.txt",
  ":(glob)**/SKILL.md",
  ":(glob)packages/core/src/plugin/skill/**/*.md",
]

const buckets = [
  ["migrations", /^packages\/core\/(?:schema\.json$|src\/database\/(?:migration[/.]|schema\.gen\.ts$))/],
  [
    "rebrand/deep-links",
    /\/deep-links?[/.-]|^packages\/(?:desktop\/.*(?:identity|installer)|app\/src\/(?:runtime\/platform\/branding|providers\/connect\/dialog))|^install$/,
  ],
  [
    "hidden-provider",
    /\/(?:hidden-provider|dialog-integration|auth\/login|plugin\/provider)\.[tj]sx?$|\/providers\/catalog\//,
  ],
  ["flags", /^packages\/schema\/src\/config\/flag\.ts$/],
  ["server-handler", /^packages\/server\/src\/handlers\//],
  ["session-core", /^packages\/core\/src\/session(?:\/|\.ts$)/],
  ["tool-runtime", /^packages\/core\/(?:src\/tool(?:\/|\.ts$)|test\/tool-registry\.test\.ts$)/],
  ["config", /^packages\/core\/src\/(?:config(?:\/|\.ts$)|generate\.ts$)/],
  ["locales", /\/i18n\//],
  [
    "generated",
    /\.gen\.[^/]+$|\/generated\/|^packages\/client\/src\/effect\/api\/|^packages\/protocol\/openapi\.json$/,
  ],
  ["tests/docs/labs", /(?:^|\/)(?:test|tests|component-tests|e2e|lab|docs)\/|\.(?:test|spec)\.[^/]+$|\.md$/],
] as const

export function classifyConflict(path: string) {
  return buckets.find((entry) => entry[1].test(path))?.[0] ?? "other"
}

type Manifest = {
  name?: string
  version?: string
  bin?: string | Record<string, string>
  workspaces?: string[] | { packages: string[] }
}

export function manifestVersion(path: string, current: Manifest, upstream: Manifest, forkCLI: Manifest) {
  if (path !== cli) return { ...current, version: upstream.version }
  if (forkCLI.name !== "shuvcode" || !versionPattern.test(forkCLI.version ?? "")) {
    throw new Error(`${cli}: fork base is missing the shuvcode name or the fork version`)
  }
  return { ...current, name: forkCLI.name, version: forkCLI.version, bin: forkCLI.bin }
}

export function hasUpstreamBrand(line: string) {
  if (/^\s*["']provider\.connect\.opencode\.name["']:\s*["']OpenCode["'],?\s*$/i.test(line)) return false
  return /\bOpenCode\b/i.test(
    line
      .replace(/\bOpenCode (?:Go|Console|Free|Zen)\b/gi, "")
      .replace(/https?:\/\/[^\s"'`<>()\]]+/g, "")
      .replace(/\bOpenCode\.(?:jsonc?|db|md|exe|m?js|cjs|ya?ml|toml|lock)\b/gi, "")
      .replace(/\.opencode(?=\/|\\|["'`\s]|$)|@opencode\//gi, ""),
  )
}

type WeaveWarning = { kind: string; file: string; message: string }

export function parseWeaveWarnings(stderr: string) {
  return stderr.split(/\r?\n/).flatMap((line) => {
    if (!line.startsWith("weave-warning: ")) return []
    const warning: WeaveWarning = JSON.parse(line.slice("weave-warning: ".length))
    if (!warning.kind || !warning.file || !warning.message) {
      throw new Error("Invalid weave-warning: expected kind, file and message")
    }
    // Keep Weave's extra evidence and entity fields in the JSON report.
    return [warning]
  })
}

function run(command: string[], options: { cwd?: string; allow?: number[] } = {}) {
  const result = Bun.spawnSync(command, { cwd: options.cwd ?? root, stdin: "ignore" })
  const stderr = result.stderr.toString()
  if (!(options.allow ?? [0]).includes(result.exitCode)) {
    throw new Error(`${command.join(" ")} exited ${result.exitCode}\n${stderr.trim()}`)
  }
  return { stdout: result.stdout.toString(), stderr, exit: result.exitCode }
}

function git(...args: string[]) {
  return run(["git", ...args]).stdout
}

function paths(output: string) {
  return output.split("\0").filter(Boolean)
}

function preview(base: string) {
  const open: { title: string; url: string; labels: { name: string }[] }[] = JSON.parse(
    run([
      "gh",
      "pr",
      "list",
      "--repo",
      "shuv1337/shuvcode",
      "--state",
      "open",
      "--limit",
      "1000",
      "--json",
      "title,url,labels",
    ]).stdout,
  )
  const syncs = open.filter(
    (pr) => /^chore\(sync\):/i.test(pr.title) || pr.labels.some((label) => label.name === "upstream-sync"),
  )
  if (syncs.length) throw new Error(`Upstream sync PR already open: ${syncs.map((pr) => pr.url).join(", ")}`)

  const latestStable = git("for-each-ref", "--sort=-version:refname", "--format=%(refname)", upstreamTags)
    .split("\n")
    .find((ref) => /^v\d+\.\d+\.\d+$/.test(ref.slice(upstreamTags.length + 1)))
  const unsynced =
    latestStable && run(["git", "merge-base", "--is-ancestor", latestStable, base], { allow: [0, 1] }).exit === 1
  const targetRef = unsynced ? latestStable : "upstream/dev"
  const target = git("rev-parse", `${targetRef}^{commit}`).trim()
  const mergeBase = git("merge-base", base, target).trim()
  const behind = Number(git("rev-list", "--count", `${base}..${target}`).trim())
  const result = run(["git", "merge-tree", "--write-tree", "--name-only", "-z", base, target], { allow: [0, 1] })
  // NUL mode: tree ID, conflict paths, an empty record, then structured diagnostics.
  const fields = result.stdout.split("\0")
  if (!/^[a-f0-9]{40,64}$/.test(fields[0] ?? ""))
    throw new Error(`git merge-tree did not return a tree\n${result.stderr}`)
  const conflicts = result.exit === 0 ? [] : fields.slice(1, fields.indexOf("", 1)).sort()
  if (result.exit && !conflicts.length)
    throw new Error(`git merge-tree failed to report conflict paths\n${result.stderr}`)
  const touched = paths(git("diff", "--name-only", "--no-renames", "-z", mergeBase, target)).sort()
  return {
    base,
    target,
    targetRef: targetRef.replace(`${upstreamTags}/`, ""),
    mergeBase,
    behind,
    touched,
    conflicts: conflicts.map((path) => ({ path, bucket: classifyConflict(path) })),
    weaveWarnings: parseWeaveWarnings(result.stderr),
  }
}

function workspaceManifests(ref: string) {
  const manifest: Manifest = JSON.parse(git("show", `${ref}:package.json`))
  const workspaces = Array.isArray(manifest.workspaces) ? manifest.workspaces : (manifest.workspaces?.packages ?? [])
  const globs = workspaces.map((workspace) => new Bun.Glob(`${workspace}/package.json`))
  return paths(git("ls-tree", "-r", "--name-only", "-z", ref)).filter(
    (path) => path === "package.json" || (path.endsWith("/package.json") && globs.some((glob) => glob.match(path))),
  )
}

function unmerged() {
  return paths(git("diff", "--name-only", "--diff-filter=U", "-z"))
}

async function apply(mergeHead: string) {
  const base = git("rev-parse", "HEAD").trim()
  const upstream = workspaceManifests(mergeHead)
  const forkCLI: Manifest = JSON.parse(git("show", `${base}:${cli}`))
  const originalConflicts = new Set(unmerged())
  const touched = paths(git("diff", "--name-only", "--no-renames", "-z", base))
  const resolved: string[] = []
  const blocked: string[] = []
  const notes: string[] = []

  for (const path of new Set([...upstream, cli])) {
    const file = Bun.file(join(root, path))
    if (!(await file.exists())) {
      if (originalConflicts.has(path)) blocked.push(`${path}: resolve the manifest deletion manually`)
      continue
    }
    const source = await file.text()
    // Keep all cleanly merged keys and any local edits outside identity-only hunks.
    const text = source.replace(
      /^<{7,} [^\n]*\n([\s\S]*?)(?:^\|{7,} [^\n]*\n[\s\S]*?)?^={7,}\r?\n([\s\S]*?)^>{7,} [^\n]*\n?/gm,
      (hunk: string, ours: string, theirs: string) => {
        const identity =
          path === cli ? /^(?: {2}"(?:version|name|bin)":| {4}"(?:shuvcode|opencode2?)":| {2}},?$)/ : /^ {2}"version":/
        return [ours, theirs].every((side) =>
          side
            .trimEnd()
            .split("\n")
            .every((line) => !line.trim() || identity.test(line)),
        )
          ? ours || theirs
          : hunk
      },
    )
    if (/^<{7,} /m.test(text) || (originalConflicts.has(path) && source === text)) {
      blocked.push(`${path}: resolve non-version conflicts manually`)
      continue
    }
    const current: Manifest = JSON.parse(text)
    const incoming: Manifest = path === cli ? {} : JSON.parse(git("show", `${mergeHead}:${path}`))
    const updated = manifestVersion(path, current, incoming, forkCLI)
    if (
      source === text &&
      updated.version === current.version &&
      updated.name === current.name &&
      JSON.stringify(updated.bin) === JSON.stringify(current.bin)
    )
      continue
    await Bun.write(file, `${JSON.stringify(updated, null, 2)}\n`)
    git("add", "--", path)
    resolved.push(path)
  }

  if (touched.some((path) => path.startsWith(".github/"))) {
    git("checkout", "--no-overlay", base, "--", ".github")
    resolved.push(".github/ (restored to the fork merge parent)")
  }

  const lock = Bun.file(join(root, "bun.lock"))
  const conflictedLock = originalConflicts.has("bun.lock")
  const lockReady = blocked.length === 0 && (await installFrozen())

  async function installFrozen() {
    const theirs = conflictedLock ? run(["git", "show", ":3:bun.lock"], { allow: [0, 128] }) : undefined
    if (theirs?.exit) {
      blocked.push("bun.lock: incoming side deleted the lockfile; resolve manually")
      return false
    }
    const savedLock = theirs && (await lock.exists()) ? await lock.arrayBuffer() : undefined
    let installed = false
    try {
      if (theirs) await Bun.write(lock, theirs.stdout)
      const install = run(["bun", "install", "--frozen-lockfile"], { allow: [0, 1] })
      if (install.exit) {
        console.error(install.stderr.trim())
        blocked.push("bun.lock: frozen install failed; reconcile the lockfile with the merged manifests and retry")
        return false
      }
      if (theirs) {
        git("add", "--", "bun.lock")
        resolved.push("bun.lock (took incoming side; frozen install passed)")
      }
      if (!theirs) notes.push("Frozen install passed.")
      installed = true
      return true
    } finally {
      if (theirs && !installed) {
        if (savedLock) await Bun.write(lock, savedLock)
        if (!savedLock && (await lock.exists())) rmSync(join(root, "bun.lock"))
      }
    }
  }

  const remaining = unmerged()
  if (touched.some((path) => path === migrationRegistry || path.startsWith(migrations))) {
    if (remaining.some((path) => path.startsWith(migrations))) {
      blocked.push(`${migrationRegistry}: resolve conflicting migration sources before generating the registry`)
    } else if (lockReady) {
      run(["bun", "run", "migration", "--registry-only"], { cwd: join(root, "packages/core") })
      git("add", "--", migrationRegistry)
      resolved.push(migrationRegistry)
    }
  }

  if (touched.some((path) => apiSource.test(path))) {
    if (remaining.some((path) => apiSource.test(path) || path.startsWith("packages/schema/src/"))) {
      blocked.push("API generation: resolve protocol/server API and schema source conflicts first")
    } else if (lockReady) {
      run(["bun", "run", "generate"], { cwd: join(root, "packages/client") })
      run(["bun", "run", "generate"], { cwd: join(root, "packages/protocol") })
      git("add", "-A", "--", ...clientOutput, ...protocolOutput)
      resolved.push("Generated client, OpenAPI document and API skill")
    }
  }
  if (touched.includes("CHANGELOG.md"))
    notes.push("TODO: verify or insert the upstream CHANGELOG.md section above the fork entries.")
  return { base, target: mergeHead, touched, resolved, blocked, notes, remaining: unmerged() }
}

const fileChecks = [
  ["packages/util/src/global.ts", /^export const app\s*=\s*["']shuvcode["']/m, "Global.app must be shuvcode"],
  ["packages/cli/src/services/service-config.ts", /\breturn 0x1337\b/, "default service port must be 0x1337"],
  [
    "packages/desktop/src/main/identity.ts",
    /^const APP_ID_BASE\s*=\s*["']dev\.shuv\.shuvcode\.desktop["']/m,
    "desktop app IDs must use the Shuvcode namespace",
  ],
  [
    "packages/desktop/electron-builder.config.ts",
    /\bconst appId\s*=\s*identity\.appID\b/,
    "desktop packaging must use the fork app ID",
  ],
  [
    "packages/app/src/runtime/platform/branding.ts",
    /^export const DESKTOP_LINK_SCHEME\s*=\s*["']shuvcode["']/m,
    "desktop scheme must be shuvcode://",
  ],
  [
    "packages/desktop/src/main/lifecycle/environment.ts",
    /\bsetAsDefaultProtocolClient\(DESKTOP_LINK_SCHEME\)/,
    "register the fork scheme",
  ],
  ["packages/core/src/plugin/provider.ts", /^export const ProviderPlugins\b/m, "find the provider registry"],
  [
    "packages/core/src/plugin/provider.ts",
    /^(?![\s\S]*(?:\bClaudeAgentPlugin\b|from\s+["'][^"']*\/claude-agent[/"']))/,
    "ProviderPlugins must not load Claude Agent",
  ],
  [
    "packages/util/src/hidden-provider.ts",
    /\bnew Set\(\[["']claude-agent["'],\s*["']opencode\.provider\.claude-agent["']\]\)/,
    "hide both Claude Agent IDs",
  ],
  [
    "packages/core/src/config/plugin/provider.ts",
    /\.filter\(\(\[id\]\) => !isHiddenProvider\(id\)\)/,
    "filter configured providers",
  ],
  [
    "packages/core/src/config/plugin/provider.ts",
    /if \(isHiddenProvider\(providerID\)\) continue/,
    "filter providers from config integration documents",
  ],
  [
    "packages/tui/src/theme/default.ts",
    /^export const DEFAULT_THEME_NAME\s*=\s*["']s2-dark["']/m,
    "TUI must default to s2-dark",
  ],
  ["packages/app/src/app.tsx", /\bdefaultTheme=["']s2-dark["']/, "app must default to s2-dark"],
  [
    "packages/app/public/oc-theme-preload.js",
    /read\(["']opencode-theme-id["']\)\s*\|\|\s*["']s2-dark["']/,
    "preload theme must default to s2-dark",
  ],
  [
    "packages/app/public/oc-theme-preload.js",
    /read\(["']opencode-color-scheme["']\)\s*\|\|\s*["']dark["']/,
    "preload color scheme must default to dark",
  ],
  [
    "packages/desktop/src/main/windows/first-paint.ts",
    /from\s+["'][^"']*\/themes\/s2-dark\.json["']/,
    "desktop first paint must use s2-dark",
  ],
  [
    "packages/schema/src/config/flag.ts",
    /\bdefaultOn\b[^=]*=\s*new Set\(\[[^\]]*["']mcp_skills["']/,
    "mcp_skills must default on",
  ],
  ["packages/gui-plugins/src/updater/desktop-policy.ts", /\benabled:\s*false\b/, "desktop updates must be disabled"],
  [
    "packages/gui-plugins/src/updater/main.ts",
    /if \(!shuvcodeDesktopUpdates\.enabled\) return/,
    "main updater must honor desktop policy",
  ],
  [
    "packages/gui-plugins/src/updater/renderer.tsx",
    /if \(ctx\.desktop && !shuvcodeDesktopUpdates\.enabled\) return/,
    "renderer updater must honor desktop policy",
  ],
] as const

const catalogProperty = String.raw`\.(provider|integration|model|providers|integrations)\b`
const catalogExpression = /\.(?:(?:provider|integration|model)\.list|providers|integrations)$/
// These consumers relay raw data, check readiness, or look up a single known entry.
// Paths and matching call sites are both required so new calls in these files are still reviewed.
const nonListCalls = new Map([
  [
    "packages/client/src/solid/data.ts",
    /^\s*(?:integration|model|provider): locationResource\(|await api\(\)\.websearch\.providers\(/,
  ],
  ["packages/app/src/session/requests/model.ts", /api\.websearch\.providers\(/],
  ["packages/app/src/session/requests/websearch.ts", /input\.providers\(effect\.sessionID\)/],
  ["packages/app/src/shell/titlebar/tab-strip.tsx", /\.list\(active\.location\) === undefined/],
  ["packages/app/src/providers/catalog/providers.ts", /\.list\(ref\) !== undefined/],
  ["packages/app/src/runtime/server/global-sync/child-store.ts", /\.list\(\{ directory \}\) !== undefined/],
  ["packages/app/src/providers/models/manage.tsx", /\blocal\.model\.list\(/],
  [
    "packages/app/src/providers/models/select-dialog.tsx",
    /\.list\(location\(\)\.ref\)\s*\?\.find\(\(integration\) => integration\.id === "openai"\)/,
  ],
  ["packages/app/src/runtime/plugin/mounted-session.ts", /\blocal\.model\.list\(\)\.find\(/],
  [
    "packages/app/src/settings/providers/console-link.tsx",
    /\.list\(location\(\)\)\s*\?\.find\(\(integration\) => integration\.id === "opencode"\)/,
  ],
  ["packages/gui-plugins/src/context/catalog.ts", /const (?:providers|models) = session\.server\.data\.location\./],
  [
    "packages/gui-plugins/src/btw/panel.tsx",
    /const models = props\.session\.server\.data\.location\.model\.list\(ref\)/,
  ],
  [
    "packages/tui/src/component/dialog-go-upsell.tsx",
    /\.integration\.list\(location\)\?\.find\(\(item\) => item\.id === "opencode"\)|const goModel = \(data\.location\.model\.list\(location\) \?\? \[\]\)\.find\(/,
  ],
  [
    "packages/tui/src/feature-plugins/sidebar/context.tsx",
    /contextUsage\(msg\(\), props\.context\.data\.location\.model\.list\(/,
  ],
  [
    "packages/tui/src/feature-plugins/prompt/footer.tsx",
    /props\.context\.data\.location\.model\.list\(session\.location\)/,
  ],
  ["packages/tui/src/mini/footer.view.tsx", /modelInfo\(props\.providers\(\), current\)/],
  ["packages/tui/src/mini/footer.ts", /modelInfo\(this\.providers\(\), current\)/],
  [
    "packages/tui/src/component/dialog-integration.tsx",
    /\.list\(location\)\?\.find\(\(item\) => item\.id === integration\.id\)/,
  ],
  ["packages/tui/src/routes/session/index.tsx", /subagentModelLabel\(.*data\.location\.model\.list\(\)/],
  // The mini footer receives the filtered runProviders catalog from its production caller.
  ["packages/tui/src/mini/footer.command.tsx", /\bprops\.providers\(\)/],
])
const catalogGuards = new Map([
  ["packages/app/src/composer/selection.ts", "omitHiddenProviderCatalog"],
  ["packages/app/src/runtime/server/global-sync/child-store.ts", "omitHiddenProviderCatalog"],
  ["packages/app/src/providers/catalog/providers.ts", "omitHiddenProviderCatalog"],
  ["packages/app/src/providers/catalog/integrations.ts", "withoutHiddenProviders"],
  ["packages/tui/src/component/use-connected.tsx", "hasConnectedProvider"],
  ["packages/tui/src/feature-plugins/sidebar/footer.tsx", "hasConnectedProvider"],
  ["packages/tui/src/component/dialog-integration.tsx", "integrationOptions"],
  ["packages/tui/src/mini/catalog.shared.ts", "runProviders"],
])
const guardDefinitions = [
  "packages/app/src/providers/catalog/order.ts",
  "packages/tui/src/util/connected-provider.ts",
  "packages/tui/src/component/dialog-integration.tsx",
  "packages/tui/src/mini/catalog.shared.ts",
]

function grepFiles(pattern: string, scope: string[]) {
  return paths(run(["git", "grep", "--untracked", "-IlzE", "-e", pattern, "--", ...scope], { allow: [0, 1] }).stdout)
}

async function gate(since: string) {
  const failures: string[] = []
  for (const [path, pattern, reason] of fileChecks) {
    const file = Bun.file(join(root, path))
    if (!(await file.exists()) || !pattern.test(await file.text())) failures.push(`${path}: ${reason}`)
  }
  const cliFile = Bun.file(join(root, cli))
  const manifest: Manifest | undefined = await cliFile.json().catch(() => undefined)
  if (
    manifest?.name !== "shuvcode" ||
    !versionPattern.test(manifest.version ?? "") ||
    typeof manifest.bin !== "object" ||
    manifest.bin?.shuvcode !== "./bin/shuvcode.mjs" ||
    Object.keys(manifest.bin).some((bin) => bin !== "shuvcode")
  )
    failures.push(`${cli}: expected the shuvcode package, fork version and only the shuvcode bin`)
  if (!(await Bun.file(join(root, "packages/cli/bin/shuvcode.mjs")).exists())) {
    failures.push("packages/cli/bin/shuvcode.mjs: missing fork entry point")
  }
  for (const path of paths(
    git("ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "packages/cli/bin"),
  )) {
    if (/\/opencode2?(?:\.|$)/i.test(path)) failures.push(`${path}: upstream CLI bin`)
  }

  const predicate = /(?:!|\bif\s*\()\s*isHiddenProvider\s*\(/
  for (const path of guardDefinitions) {
    const file = Bun.file(join(root, path))
    if (!(await file.exists()) || !predicate.test(await file.text()))
      failures.push(`${path}: missing isHiddenProvider guard`)
  }
  const sources = ["app", "cli", "client", "desktop", "gui-plugins", "sdk", "session-ui", "tui"].flatMap((pkg) =>
    ["ts", "tsx"].map((ext) => `:(glob)packages/${pkg}/src/**/*.${ext}`),
  )
  const catalogFiles = grepFiles(catalogProperty, [
    ...sources,
    ":(exclude,glob)**/generated/**",
    ":(exclude,glob)packages/client/src/effect/api/**",
    ":(exclude,glob)**/*.test.*",
    ":(exclude,glob)**/*.lab.*",
    ":(exclude,glob)**/*.fixture.*",
  ])
  const ts = await import("typescript")
  for (const path of catalogFiles) {
    const text = await Bun.file(join(root, path)).text()
    const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
    const guard = catalogGuards.get(path)
    const allow = nonListCalls.get(path)
    const lines = text.split("\n")
    const visit = (node: Node) => {
      if (ts.isCallExpression(node) && catalogExpression.test(node.expression.getText(source).replace(/\s/g, ""))) {
        const position = source.getLineAndCharacterOfPosition(node.getStart(source))
        // Examine the enclosing block so an unrelated picker in the same file can't satisfy the check.
        const scope = ts.findAncestor(node.parent, ts.isBlock)?.getText(source) ?? node.parent.getText(source)
        const guarded = predicate.test(scope) || (guard && new RegExp(`\\b${guard}\\s*\\(`).test(scope))
        const end = source.getLineAndCharacterOfPosition(node.getEnd()).line
        const callSite = lines.slice(position.line, end + 1).join("\n")
        const chainedCall = ts.isPropertyAccessExpression(node.parent) && ts.isCallExpression(node.parent.parent)
        if (!guarded && !allow?.test(callSite) && !(chainedCall && allow?.test(node.parent.parent.getText(source)))) {
          failures.push(
            `${path}:${position.line + 1}: provider/integration/model list needs an isHiddenProvider filter`,
          )
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
  for (const path of grepFiles(String.raw`["'][^"']*claudeAgent[^"']*["'][[:space:]]*:`, [
    "packages",
    ":(exclude,glob)**/fixtures/**",
  ])) {
    if (path.includes("/i18n/")) failures.push(`${path}: Claude Agent translation key`)
  }

  const shipped = [":(exclude,glob)**/*.test.*", ":(exclude,glob)**/*.spec.*", ":(exclude,glob)**/*.md"]
  for (const path of grepFiles(String.raw`(anomalyco/opencode[^[:space:]]*/install|opencode\.ai/install)`, [
    "install",
    "packages/cli",
    "packages/core/src/installation",
    "packages/desktop",
    "packages/gui-plugins",
    ...shipped,
  ]))
    failures.push(`${path}: upstream curl installer`)
  for (const path of grepFiles(
    String.raw`(~|\$\{?HOME\}?)/["']?\.opencode(/|["'])|["']\.opencode/(bin|desktop-ssh)|["']\.opencode["'],[[:space:]]*["'](bin|desktop-ssh)|homedir\(\),[[:space:]]*["']\.opencode["']`,
    ["packages/desktop", "packages/gui-plugins", ...shipped],
  ))
    failures.push(`${path}: remote install uses the upstream home directory`)

  failures.push(...(await brandFailures(since)))
  for (const args of [[], ["--cached"]]) {
    const diff = run(["git", "diff", "--no-color", "--check", ...args], { allow: [0, 2] })
    failures.push(...diff.stdout.split("\n").filter((line) => /^.+:\d+: /.test(line)))
  }
  const leaks = await scanGitleaks(since)
  failures.push(...leaks.findings)
  return { since, failures: [...new Set(failures)].sort(), gitleaks: leaks.status }
}

async function brandFailures(since: string) {
  const failures: string[] = []
  const copyPaths = [...brandPaths, ":(exclude,glob)**/*.test.*"]
  for (const line of addedLines(since, copyPaths)) {
    if (hasUpstreamBrand(line.text)) failures.push(`${line.path}:${line.number}: upstream app name`)
  }
  for (const path of paths(git("ls-files", "--others", "--exclude-standard", "-z", "--", ...copyPaths))) {
    const text = await Bun.file(join(root, path)).text()
    text.split("\n").forEach((line, index) => {
      if (hasUpstreamBrand(line)) failures.push(`${path}:${index + 1}: upstream app name`)
    })
  }
  return failures
}

function* addedLines(since: string, scope: string[]) {
  const diff = git(
    "-c",
    "core.quotePath=false",
    "diff",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    "--no-renames",
    "--src-prefix=a/",
    "--dst-prefix=b/",
    "--unified=0",
    "--inter-hunk-context=0",
    since,
    "--",
    ...scope,
  )
  let path = ""
  let lineNumber = 0
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) path = ""
    if (!path && line.startsWith("+++ b/")) {
      path = line.slice(6).replace(/\t$/, "")
      continue
    }
    const hunk = /^@@ -[\d,]+ \+(\d+)(?:,\d+)? @@/.exec(line)
    if (hunk) lineNumber = Number(hunk[1])
    if (!path || !line.startsWith("+")) continue
    yield { path, number: lineNumber++, text: line.slice(1) }
  }
}

async function scanGitleaks(since: string) {
  const gitleaks = Bun.which("gitleaks")
  if (!gitleaks) return { status: "not installed; skipped", findings: [] }
  const directory = mkdtempSync(join(tmpdir(), "shuvcode-sync-"))
  try {
    const deleted = new Set(paths(git("ls-files", "--deleted", "-z")))
    const tracked = paths(git("ls-files", "--cached", "--deduplicate", "-z")).filter((path) => !deleted.has(path))
    // Export tracked working-tree bytes, including staged additions, without .git or ignored build output.
    const archive = Bun.spawn(["tar", "-cf", "-", "--no-recursion", "--null", "-T", "-"], {
      cwd: root,
      stdin: Buffer.from(`${tracked.join("\0")}\0`),
      stderr: "inherit",
    })
    const extract = Bun.spawn(["tar", "-xf", "-"], {
      cwd: directory,
      stdin: archive.stdout,
      stderr: "inherit",
    })
    if ((await Promise.all([archive.exited, extract.exited])).some((code) => code !== 0)) {
      throw new Error("Could not export the tracked working tree for gitleaks")
    }
    const scan = Bun.spawnSync(
      [
        gitleaks,
        "dir",
        ".",
        "--no-banner",
        "--redact=100",
        "--log-level",
        "error",
        "--timeout",
        "45",
        "--exit-code",
        "17",
        "--report-format",
        "json",
        "--report-path",
        "-",
      ],
      { cwd: directory },
    )
    if (![0, 17].includes(scan.exitCode)) throw new Error(`gitleaks scan failed (exit ${scan.exitCode})`)
    const output = scan.stdout.toString().trim()
    const report: { File: string; StartLine: number; EndLine: number; RuleID: string; Tags?: string[] }[] = output
      ? (JSON.parse(output) ?? [])
      : []
    // A finding can span lines. Report only those that intersect new working-tree lines.
    const scopes = [...new Set(report.map((finding) => `:(literal)${finding.File}`))]
    const changed = scopes.length ? [...addedLines(since, scopes)] : []
    const findings = report.filter((finding) =>
      changed.some(
        (line) => line.path === finding.File && line.number >= finding.StartLine && line.number <= finding.EndLine,
      ),
    )
    return {
      status: findings.length ? `${findings.length} new findings` : "passed (no new findings)",
      findings: findings.map((finding) => {
        const decoded = finding.Tags?.filter((tag) => tag.startsWith("decoded:")).join(", ")
        return `${finding.File}:${finding.StartLine}: gitleaks ${finding.RuleID}${decoded ? ` (${decoded})` : ""}`
      }),
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

const relatedTests = [
  ["packages/cli/src/commands/handlers/auth/login.ts", "packages/cli/test/auth-login-choices.test.ts"],
  ["packages/core/src/database/migration", "packages/core/test/database-migration.test.ts"],
  ["packages/core/src/session/execution/restart", "packages/core/test/session-execution.test.ts"],
  ["packages/core/src/tool", "packages/core/test/tool-registry.test.ts"],
  ["packages/core/src/config", "packages/core/test/config/config.test.ts"],
  ["packages/server/src/handlers/session", "packages/server/test/session-prompt.test.ts"],
  ["packages/server/src/handlers/session", "packages/server/test/session-unarchive.test.ts"],
  ["packages/schema/src/config/flag.ts", "packages/core/test/flag.test.ts"],
  ["packages/tui/src/component/dialog-integration", "packages/tui/test/cli/tui/dialog-integration.test.tsx"],
] as const

function testShortlist(touched: string[], conflicts: string[], target: string) {
  const workspaces = new Set([
    ...workspaceManifests("HEAD").map((path) => dirname(path)),
    ...workspaceManifests(target).map((path) => dirname(path)),
  ])
  const isTest = (path: string) => /\.(?:test\.tsx?|spec\.ts)$/.test(path)
  const targetPaths = new Set(paths(git("ls-tree", "-r", "--name-only", "-z", target)))
  const tests = new Set([
    ...paths(git("ls-files", "-z", "--", "*.test.ts", "*.test.tsx", "*.spec.ts")).filter(
      (path) => !touched.includes(path) || targetPaths.has(path) || conflicts.includes(path),
    ),
    ...touched.filter((path) => isTest(path) && targetPaths.has(path)),
  ])
  const pkgName = (path: string) => {
    const pkg = /^(?:packages\/(?:plugins\/|data\/)?|services\/)[^/]+/.exec(path)?.[0]
    return pkg && workspaces.has(pkg) ? pkg : undefined
  }
  const neighbors = (path: string) => {
    const pkg = pkgName(path)
    if (!pkg || !/\.tsx?$/.test(path) || isTest(path)) return []
    const source = path
      .slice(pkg.length + 1)
      .replace(/^src\//, "")
      .replace(/\.tsx?$/, "")
    const [name, parent] = source.split("/").reverse()
    return [
      ...relatedTests.filter(([prefix]) => path.startsWith(prefix)).map(([, test]) => test),
      ...[
        `${pkg}/src/${source}`,
        `${pkg}/test/${source}`,
        `${pkg}/test/${parent}-${name}`,
        `${pkg}/test/${name}`,
      ].flatMap((stem) => [`${stem}.test.ts`, `${stem}.test.tsx`]),
    ]
  }
  const selected = new Map<string, string[]>()
  for (const test of new Set([
    ...conflicts,
    ...conflicts.flatMap(neighbors),
    ...touched,
    ...touched.flatMap(neighbors),
  ])) {
    if (!tests.has(test)) continue
    const pkg = pkgName(test)
    if (!pkg || pkg === "packages/cli-rs") continue
    const kind = test.includes("/component-tests/") ? "component" : test.includes("/e2e/") ? "e2e" : "unit"
    if (kind === "unit" && test.endsWith(".spec.ts")) continue
    const key = `${pkg}:${kind}`
    const files = selected.get(key) ?? []
    if (files.length < 8) selected.set(key, [...files, test])
  }
  return [...selected]
    .sort(([left], [right]) => left.localeCompare(right, "en"))
    .map(([key, files]) => {
      const [pkg = "", kind] = key.split(":")
      const runner =
        kind === "component"
          ? "bun run test:components"
          : kind === "e2e"
            ? "bun run test:e2e"
            : pkg === "packages/core"
              ? "bun run script/test.ts"
              : pkg === "packages/app"
                ? "bun test --conditions=browser --isolate --preload ../ui/test/solid-jsx.ts --preload ./happydom.ts"
                : "bun test"
      return `(cd ${pkg} && ${runner} ${files.map((path) => `'./${path.slice(pkg.length + 1).replaceAll("'", "'\\''")}'`).join(" ")})`
    })
}

if (import.meta.main) {
  await main().catch((error: Error) => {
    console.error(error.message)
    process.exitCode = 1
  })
}

async function main() {
  const args = parseArgs({
    options: {
      apply: { type: "boolean" },
      gate: { type: "boolean" },
      since: { type: "string" },
      json: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  }).values
  if (args.help) {
    console.log(`Usage: bun run sync:preflight [--gate | --apply] [--since <ref>] [--json <file>]
Default: fetch fork and upstream refs, preview conflicts, and gate the working tree.
--gate: gate the working tree without fetching or previewing a merge.
--apply: stage mechanical resolutions in a single-target merge already in progress.
--since: base commit for the added-line brand check (default: ${fork}).`)
    return
  }
  if (args.apply && args.gate) throw new Error("Choose --apply or --gate")
  const mergeHead = args.apply
    ? run(["git", "rev-parse", "--verify", "--quiet", "MERGE_HEAD"], { allow: [0, 1] }).stdout.trim()
    : undefined
  if (args.apply && !mergeHead) throw new Error("--apply requires an in-progress merge (MERGE_HEAD)")
  if (!args.gate && !args.apply) {
    git("fetch", "--quiet", "--prune", "--no-tags", "upstream", "dev", `+refs/tags/*:${upstreamTags}/*`)
    git("fetch", "--quiet", "--prune", "--no-tags", "origin")
  }
  const base = git("rev-parse", "--verify", "--end-of-options", `${args.since ?? fork}^{commit}`).trim()
  const planned = args.gate || mergeHead ? undefined : preview(git("rev-parse", fork).trim())
  const applied = mergeHead ? await apply(mergeHead) : undefined
  const checked = await gate(base)
  const changes = planned ?? applied
  const tests = changes
    ? testShortlist(
        changes.touched,
        planned?.conflicts.map((item) => item.path) ?? applied?.remaining ?? [],
        changes.target,
      )
    : []

  console.log("### Shuvcode sync preflight\n")
  if (planned) {
    console.log(
      `- Fork \`${planned.base.slice(0, 10)}\`; target \`${planned.targetRef}\` @ \`${planned.target.slice(0, 10)}\`; merge base \`${planned.mergeBase.slice(0, 10)}\`.`,
    )
    console.log(
      `- ${planned.behind} upstream commits behind; ${planned.touched.length} touched paths; **${planned.conflicts.length} conflicted files**.`,
    )
    console.log("- Open sync PRs: none.")
    for (const bucket of [...new Set(planned.conflicts.map((item) => item.bucket))]) {
      const files = planned.conflicts.filter((item) => item.bucket === bucket)
      console.log(`  - ${bucket} (${files.length}): ${files.map((item) => `\`${item.path}\``).join(", ")}`)
    }
    const warnings = [...new Set(planned.weaveWarnings.map((item) => item.kind))].sort()
    console.log(
      `- Weave warnings (${planned.weaveWarnings.length}): ${warnings.map((kind) => `${kind} (${planned.weaveWarnings.filter((item) => item.kind === kind).length})`).join(", ") || "none"}.`,
    )
  }
  if (applied) {
    console.log(`- Mechanical resolutions staged: ${applied.resolved.join(", ") || "none"}.`)
    console.log(`- Remaining conflicts: ${applied.remaining.join(", ") || "none"}.`)
    for (const note of [...applied.notes, ...applied.blocked]) console.log(`  - ${note}`)
  }
  console.log(
    `- Working-tree fork gate: **${checked.failures.length ? "FAIL" : "PASS"}** (brand since \`${base.slice(0, 10)}\`; gitleaks: ${checked.gitleaks}).`,
  )
  for (const failure of checked.failures) console.log(`  - ${failure}`)
  if (tests.length) console.log(`- Focused tests (suggested):\n${tests.map((test) => `  - \`${test}\``).join("\n")}`)
  if (args.json) await Bun.write(args.json, `${JSON.stringify({ planned, applied, gate: checked, tests }, null, 2)}\n`)
  if (checked.failures.length || applied?.blocked.length) process.exitCode = 1
}
