#!/usr/bin/env bun

import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { dirname, join } from "node:path"
import { parseArgs } from "node:util"
import ts, { type CallExpression, type Node } from "typescript"

const root = join(import.meta.dirname, "..")
const fork = "origin/integration-v2"
const upstreamTags = "refs/sync-preflight/upstream-tags"
const cli = "packages/cli/package.json"
const migrationRegistry = "packages/core/src/database/migration.gen.ts"
const migrations = "packages/core/src/database/migration/"
const versionPattern = /^\d+\.\d+\.\d+-shuv\.\d+$/
const apiOutput = [
  "packages/client/src/promise/generated",
  "packages/client/src/effect/generated",
  "packages/client/src/effect/api",
  "packages/protocol/openapi.json",
  "packages/core/src/plugin/skill/opencode",
]
const apiSource = /^(?:packages\/(?:protocol|schema)\/src\/|packages\/server\/src\/(?:handlers\/|routes|.*http.?api))/i
const brandPaths = [
  ":(glob)packages/ui/src/i18n/*.ts",
  ":(glob)packages/core/src/plugin/system-prompt/*.txt",
  ":(glob)**/SKILL.md",
  ":(exclude).opencode",
  ":(glob)packages/core/src/plugin/skill/**/*.md",
]

const buckets = [
  ["migrations", /^packages\/core\/(?:schema\.json$|src\/database\/(?:migration[/.]|schema\.gen\.ts$))/],
  ["rebrand/deep-links", /\/deep-links?[/.-]|^packages\/desktop\/.*(?:identity|installer)|^install$/],
  [
    "hidden-provider",
    /\/(?:hidden-provider|dialog-integration|auth\/login|plugin\/provider)\.[tj]sx?$|^packages\/core\/src\/identity\.ts$/,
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
  return /\bOpenCode\b/i.test(
    line
      .replace(/\bOpenCode (?:Go|Console|Free|Zen)\b/gi, "")
      .replace(/(?:https?|opencode):\/\/[^\s"'`<>()\]]+/g, "")
      .replace(/\bOpenCode\.(?:jsonc?|db|md|exe|m?js|cjs|ya?ml|toml|lock)\b/gi, "")
      .replace(/\.opencode(?=\/|\\|["'`\s]|$)|@opencode\//gi, ""),
  )
}

const acceptedBrandCopy = new Set(["dialog.model.unpaid.freeModels.title: Free models provided by OpenCode"])

export function brandViolations(path: string, text: string, added?: ReadonlySet<number>) {
  if (path.startsWith(".opencode/")) return []
  if (!path.includes("/i18n/")) {
    return text
      .split("\n")
      .flatMap((line, index) => ((!added || added.has(index + 1)) && hasUpstreamBrand(line) ? [index + 1] : []))
  }

  const source = parseSource(path, text)
  const violations: number[] = []
  walk(source, (node) => {
    if (!ts.isPropertyAssignment(node) || (!ts.isStringLiteralLike(node.name) && !ts.isIdentifier(node.name))) return
    const key = node.name.text
    if (/^(?:command\.provider\.connect\.description$|provider\.connect\.(?:opencode|console)\.)/.test(key)) return
    const value = node.initializer
    if (
      ts.isStringLiteralLike(value) &&
      !acceptedBrandCopy.has(`${key}: ${value.text}`) &&
      hasUpstreamBrand(value.text)
    ) {
      const end = source.getLineAndCharacterOfPosition(value.getEnd() - 1).line + 1
      for (let line = lineOf(source, value); line <= end; line++) {
        if (!added || added.has(line)) {
          violations.push(line)
          break
        }
      }
    }
  })
  return violations
}

type WeaveWarning = { kind: string; file: string; message: string }

export function parseWeaveWarnings(stderr: string) {
  return stderr.split(/\r?\n/).flatMap((line) => {
    const prefix = "weave-warning:"
    if (!line.startsWith(prefix)) return []
    try {
      const warning: WeaveWarning = JSON.parse(line.slice(prefix.length))
      if (warning?.kind && warning.file && warning.message) return [warning]
    } catch {
      // A driver advisory should never hide an otherwise valid merge preview.
    }
    return [{ kind: "unparsed warning", file: "", message: line }]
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

export function pinnedTarget(input: string, cwd = root) {
  const targetRef = input.startsWith(`${upstreamTags}/`) ? input : `${upstreamTags}/${input}`
  const ref = run(["git", "show-ref", "--verify", "--hash", "--", targetRef], {
    cwd,
    allow: [0, 1, 128],
  })
  const object = ref.stdout.trim()
  const target = object
    ? run(["git", "rev-parse", "--verify", "--quiet", `${object}^{commit}`], { cwd, allow: [0, 1] }).stdout.trim()
    : ""
  if (!target) {
    const tag = targetRef.slice(upstreamTags.length + 1)
    const refspec = `+refs/tags/${tag}:${targetRef}`.replaceAll("'", "'\\''")
    throw new Error(
      `--target ${JSON.stringify(input)} must name an already-fetched tag under ${upstreamTags}/ that points to a commit; fetch it with: git fetch --no-tags upstream '${refspec}'` +
        (ref.exit === 128 ? `\n${ref.stderr.trim()}` : ""),
    )
  }
  return { targetRef, target }
}

function defaultTarget(base: string) {
  const latestStable = git("for-each-ref", "--sort=-version:refname", "--format=%(refname)", upstreamTags)
    .split("\n")
    .find((ref) => /^v\d+\.\d+\.\d+$/.test(ref.slice(upstreamTags.length + 1)))
  const unsynced =
    latestStable && run(["git", "merge-base", "--is-ancestor", latestStable, base], { allow: [0, 1] }).exit === 1
  const targetRef = unsynced ? latestStable : "upstream/dev"
  return { targetRef, target: git("rev-parse", `${targetRef}^{commit}`).trim() }
}

function preview(base: string, pinned?: ReturnType<typeof pinnedTarget>) {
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

  const { targetRef, target } = pinned ?? defaultTarget(base)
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

export function resolveIdentityHunks(path: string, text: string) {
  const isBinEntry = ([name, target]: [string, unknown]) =>
    /^(?:shuvcode|opencode2?)$/.test(name) && typeof target === "string"
  const allowed = (side: string, inBin: boolean) => {
    // Parse complete properties to distinguish a CLI bin object from identically named dependencies.
    try {
      const entries: Record<string, string | object> = JSON.parse(`{${side.trim().replace(/,$/, "")}}`)
      if (inBin) return Object.entries(entries).every(isBinEntry)
      return Object.entries(entries).every(
        ([key, value]) =>
          (key === "version" && typeof value === "string") ||
          (path === cli &&
            ((key === "name" && typeof value === "string") ||
              (key === "bin" &&
                value !== null &&
                typeof value === "object" &&
                !Array.isArray(value) &&
                Object.entries(value).every(isBinEntry)))),
      )
    } catch {
      return false
    }
  }
  return text.replace(
    /^<{7,} [^\n]*\n([\s\S]*?)(?:^\|{7,} [^\n]*\n[\s\S]*?)?^={7,}\r?\n([\s\S]*?)^>{7,} [^\n]*\n?/gm,
    (hunk: string, ours: string, theirs: string, offset: number) => {
      const inBin =
        path === cli &&
        /^ {2}"bin":[ \t]*\{[ \t]*\r?\n(?: {4}"[^"\r\n]+"[^\r\n]*\r?\n)*(?![\s\S])/m.test(text.slice(0, offset))
      // A nested "version"/"name" has different indentation from a manifest identity property.
      const indent = inBin ? /^ {4}"/ : /^ {2}"/
      if ([ours, theirs].some((side) => side.trim() && !indent.test(side))) return hunk
      return allowed(ours, inBin) && allowed(theirs, inBin) ? ours || theirs : hunk
    },
  )
}

async function apply(mergeHead: string) {
  const base = git("rev-parse", "HEAD").trim()
  const upstream = workspaceManifests(mergeHead)
  const forkCLI: Manifest = JSON.parse(git("show", `${base}:${cli}`))
  const originalConflicts = new Set(unmerged())
  const touched = [
    ...new Set([...paths(git("diff", "--name-only", "--no-renames", "-z", base)), ...originalConflicts]),
  ].sort()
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
    const text = resolveIdentityHunks(path, source)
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
    git("rm", "-r", "-q", "-f", "--ignore-unmatch", "--", ".github")
    if (git("ls-tree", "--name-only", base, "--", ".github").trim()) git("checkout", base, "--", ".github")
    resolved.push(".github/ (restored to the fork merge parent)")
  }

  const conflictedLock = originalConflicts.has("bun.lock")
  const lockReady = blocked.length === 0 && (await installFrozen())

  async function installFrozen() {
    if (conflictedLock && run(["git", "checkout", "--theirs", "--", "bun.lock"], { allow: [0, 1] }).exit) {
      blocked.push("bun.lock: incoming side deleted the lockfile; resolve manually")
      return false
    }
    const install = Bun.spawnSync(["bun", "install", "--frozen-lockfile"], { cwd: root, stdin: "ignore" })
    if (install.exitCode) {
      if (conflictedLock) git("checkout", "-m", "--", "bun.lock")
      console.error(install.stderr.toString().trim())
      blocked.push("bun.lock: frozen install failed; reconcile the lockfile with the merged manifests and retry")
      return false
    }
    if (conflictedLock) {
      git("add", "--", "bun.lock")
      resolved.push("bun.lock (took incoming side; frozen install passed)")
    }
    if (!conflictedLock) notes.push("Frozen install passed.")
    return true
  }

  const remaining = unmerged()
  if (touched.some((path) => path === migrationRegistry || path.startsWith(migrations))) {
    const migrationBlocked = remaining.some((path) => path.startsWith(migrations))
    if (migrationBlocked) {
      blocked.push(`${migrationRegistry}: resolve conflicting migration sources before generating the registry`)
    }
    if (!lockReady) notes.push("Migration registry generation skipped: frozen install is not ready.")
    if (lockReady && !migrationBlocked) {
      run(["bun", "run", "migration", "--registry-only"], { cwd: join(root, "packages/core") })
      git("add", "--", migrationRegistry)
      resolved.push(migrationRegistry)
    }
  }

  if (
    touched.some(
      (path) => apiSource.test(path) || apiOutput.some((output) => path === output || path.startsWith(`${output}/`)),
    )
  ) {
    const apiBlocked = remaining.some((path) => apiSource.test(path))
    if (apiBlocked) {
      blocked.push("API generation: resolve protocol/server API and schema source conflicts first")
    }
    if (!lockReady) notes.push("API generation skipped: frozen install is not ready.")
    if (lockReady && !apiBlocked) {
      run(["bun", "run", "generate"], { cwd: join(root, "packages/client") })
      run(["bun", "run", "generate"], { cwd: join(root, "packages/protocol") })
      git("add", "-A", "--", ...apiOutput)
      resolved.push("Generated client, OpenAPI document and API skill")
    }
  }
  if (touched.includes("CHANGELOG.md"))
    notes.push("TODO: verify or insert the upstream CHANGELOG.md section above the fork entries.")
  return { base, target: mergeHead, touched, resolved, blocked, notes, remaining: unmerged() }
}

const fileChecks = [
  [
    "package.json",
    /"@opentunnel\/client@0\.6\.2":"patches\/@opentunnel%2Fclient@0\.6\.2\.patch"/,
    "retain the ShuvTunnel client patch in patchedDependencies",
  ],
  [
    "package.json",
    /"@opentunnel\/protocol@0\.6\.2":"patches\/@opentunnel%2Fprotocol@0\.6\.2\.patch"/,
    "retain the ShuvTunnel protocol patch in patchedDependencies",
  ],
  ["packages/util/src/global.ts", /^export const app\s*=\s*["']shuvcode["']/m, "Global.app must be shuvcode"],
  ["packages/cli/src/services/service-config.ts", /\breturn 0x1337\b/, "default service port must be 0x1337"],
  [
    "packages/cli/src/services/service-config.ts",
    /if \(channel === ["']local["']\)\s*(?:\{\s*)?return 0x1338\b/,
    "local service port must be 0x1338",
  ],
  ["packages/core/src/plugin/provider.ts", /^export const ProviderPlugins\b/m, "find the provider registry"],
  [
    "packages/core/src/identity.ts",
    /provider\.identity && !isHiddenProvider\(id\)/,
    "filter hidden providers when creating identity integrations",
  ],
  [
    "packages/core/src/plugin/provider.ts",
    /\]\.filter\(\(plugin\) => plugin\.id !== ["']opencode\.provider\.claude-agent["']\)/,
    "filter the upstream Claude Agent plugin ID from ProviderPlugins",
  ],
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
    /if \(isHiddenProvider\(providerID\)\)\s*continue/,
    "filter providers from config integration documents",
  ],
  [
    "packages/core/src/config/plugin/provider.ts",
    /!isHiddenProvider\(configuredDefault\.providerID\)/,
    "filter the configured default model's provider",
  ],
  [
    "packages/tui/src/theme/default.ts",
    /^export const DEFAULT_THEME_NAME\s*=\s*["']s2-dark["']/m,
    "TUI must default to s2-dark",
  ],
  [
    "packages/schema/src/config/flag.ts",
    /\bdefaultOn\b[^=]*=\s*new Set\(\[[^\]]*["']mcp_skills["']/,
    "mcp_skills must default on",
  ],
  ["packages/schema/src/config/flag.ts", /\bdesktop_update:/, "retain the Desktop update flag"],
] as const

const catalogProperty = String.raw`\.(provider|integration|model|providers|integrations)\b`
// These consumers relay raw data, check readiness, or look up a single known entry.
// Paths and matching call sites are both required so new calls in these files are still reviewed.
const nonListCalls = new Map([
  [
    "packages/client/src/solid/data.ts",
    /^(?:locationResource\("(?:integration|model|provider)",\(location\)=>api\(\)\.(?:integration|model|provider)\.list\(\{location\}\)(?:,\{alias:true\})?\)|providers=awaitapi\(\)\.websearch\.providers\(input\))$/,
  ],
  [
    "packages/tui/src/component/dialog-go-upsell.tsx",
    /^data\.location\.integration\.list\(location\)\?\.find\(\(item\)=>item\.id==="opencode"\)$/,
  ],
  [
    "packages/tui/src/feature-plugins/sidebar/context.tsx",
    /^contextUsage\(msg\(\),props\.context\.data\.location\.model\.list\(session\(\)\?\.location\),session\(\)\?\.revert\?\.messageID\)$/,
  ],
  [
    "packages/tui/src/feature-plugins/prompt/footer.tsx",
    /^contextUsage\(props\.context\.data\.session\.message\.list\(props\.sessionID\),props\.context\.data\.location\.model\.list\(session\.location\),session\.revert\?\.messageID,?\)$/,
  ],
  [
    "packages/tui/src/component/dialog-integration.tsx",
    /^data\.location\.integration\.list\(location\)\?\.find\(\(item\)=>item\.id===integration\.id\)$/,
  ],
  [
    "packages/tui/src/routes/session/index.tsx",
    /^subagentModelLabel\(stringValue\(props\.input\.model\),data\.location\.model\.list\(\)\)$/,
  ],
])
const filteredCalls = new Map([
  // The mini footer receives the filtered runProviders catalog from its production caller.
  ["packages/tui/src/mini/footer.view.tsx", /^props\.providers\(\)$/],
  ["packages/tui/src/mini/footer.ts", /^this\.providers\(\)$/],
  ["packages/tui/src/mini/footer.command.tsx", /^props\.providers\(\)$/],
])
const catalogGuards = new Map([
  ["packages/tui/src/component/use-connected.tsx", "hasConnectedProvider"],
  ["packages/tui/src/feature-plugins/sidebar/footer.tsx", "hasConnectedProvider"],
  ["packages/tui/src/component/dialog-integration.tsx", "integrationOptions"],
  ["packages/tui/src/mini/catalog.shared.ts", "runProviders"],
])
const guardDefinitions = new Map([
  ["packages/tui/src/util/connected-provider.ts", { hasConnectedProvider: 3 }],
  ["packages/tui/src/component/dialog-integration.tsx", { integrationOptions: 1 }],
  ["packages/tui/src/mini/catalog.shared.ts", { runProviders: 2 }],
])

function parseSource(path: string, text: string) {
  return ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
}

function lineOf(source: Node, node: Node) {
  return source.getSourceFile().getLineAndCharacterOfPosition(node.getStart()).line + 1
}

function walk(node: Node, visit: (node: Node) => void) {
  visit(node)
  ts.forEachChild(node, (child) => walk(child, visit))
}

function callName(node: CallExpression) {
  return ts.isIdentifier(node.expression)
    ? node.expression.text
    : ts.isPropertyAccessExpression(node.expression)
      ? node.expression.name.text
      : ""
}

function predicateCalls(node: Node) {
  let count = 0
  walk(node, (child) => {
    if (ts.isCallExpression(child) && ts.isIdentifier(child.expression) && child.expression.text === "isHiddenProvider")
      count++
  })
  return count
}

const commentFree = ts.createPrinter({ removeComments: true })

function normalized(node: Node) {
  return commentFree
    .printNode(ts.EmitHint.Unspecified, node, node.getSourceFile())
    .replace(/("(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|`(?:[^`\\]|\\[\s\S])*`)|\s+/g, "$1")
}

export function invariantViolations(path: string, text: string) {
  const patterns = fileChecks.filter(([file]) => file === path)
  if (!patterns.length) return []
  const code =
    path === "package.json" && text
      ? JSON.stringify(JSON.parse(text).patchedDependencies ?? {})
      : commentFree.printFile(parseSource(path, text))
  return patterns.flatMap(([, pattern, reason]) => (text && pattern.test(code) ? [] : [reason]))
}

export function catalogViolations(path: string, text: string) {
  const source = parseSource(path, text)
  const failures: string[] = []
  const definitions = guardDefinitions.get(path)
  const functions = new Map<string, number>()
  const guards = new Map<CallExpression, number>()

  walk(source, (node) => {
    if (definitions && ts.isFunctionDeclaration(node) && node.name && node.body) {
      functions.set(node.name.text, predicateCalls(node.body))
    }
    if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return
    const method = node.expression.name.text
    const receiver = node.expression.expression
    // Catalog receivers reached only through a destructured or aliased binding are out of scope.
    if (
      method !== "providers" &&
      method !== "integrations" &&
      !(
        method === "list" &&
        ts.isPropertyAccessExpression(receiver) &&
        /^(provider|integration|model)$/.test(receiver.name.text)
      )
    )
      return

    if (
      ts.isBinaryExpression(node.parent) &&
      node.parent.left === node &&
      (node.parent.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
        node.parent.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken) &&
      ts.isIdentifier(node.parent.right) &&
      node.parent.right.text === "undefined"
    )
      return

    if (filteredCalls.get(path)?.test(normalized(node))) return
    const allowed = nonListCalls.get(path)
    if (allowed) {
      let input: Node = node
      while (
        ts.isParenthesizedExpression(input.parent) ||
        ts.isAwaitExpression(input.parent) ||
        (ts.isBinaryExpression(input.parent) &&
          input.parent.left === input &&
          input.parent.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
      )
        input = input.parent
      if (ts.isArrowFunction(input.parent) && input.parent.body === input) input = input.parent
      const access = input.parent
      const lookup =
        ts.isPropertyAccessExpression(access) &&
        access.name.text === "find" &&
        ts.isCallExpression(access.parent) &&
        access.parent.expression === access
          ? access.parent
          : undefined
      const consumer =
        lookup ??
        ((ts.isVariableDeclaration(access) && access.initializer === input) ||
        (ts.isCallExpression(access) && access.arguments.some((arg) => arg === input))
          ? access
          : undefined)
      const expression = consumer && normalized(consumer)
      if (expression && allowed.test(expression)) return
    }
    const guard = trace(node, new Set())
    if (guard) {
      const used = guards.get(guard) ?? 0
      const capacity = { hasConnectedProvider: 3, runProviders: 2 }[callName(guard)] ?? 1
      if (used < capacity) {
        guards.set(guard, used + 1)
        return
      }
    }
    failures.push(`${lineOf(source, node)}: provider/integration/model list needs an isHiddenProvider filter`)
  })

  for (const [name, count] of Object.entries(definitions ?? {})) {
    if ((functions.get(name) ?? 0) < count) failures.push(`${name}: missing isHiddenProvider guard`)
  }
  return failures

  // Follow the list through its own chain and bindings in the current block. A guard on
  // an unrelated statement, a sibling list, or a comment is never evidence for this list.
  function trace(start: Node, seen: Set<Node>): CallExpression | undefined {
    if (seen.has(start)) return
    seen.add(start)
    let tupleIndex: number | undefined
    for (let node = start; node.parent; node = node.parent) {
      const parent = node.parent
      if (ts.isVariableDeclaration(parent)) {
        const name =
          ts.isArrayBindingPattern(parent.name) && tupleIndex !== undefined
            ? parent.name.elements[tupleIndex]?.getChildAt(0)
            : parent.name
        const statement = parent.parent.parent
        if (!name || !ts.isIdentifier(name) || !ts.isVariableStatement(statement) || !ts.isBlock(statement.parent))
          return
        for (const next of statement.parent.statements.slice(statement.parent.statements.indexOf(statement) + 1)) {
          let guarded: CallExpression | undefined
          walk(next, (use) => {
            if (
              !guarded &&
              ts.isIdentifier(use) &&
              use.text === name.text &&
              !(ts.isPropertyAccessExpression(use.parent) && use.parent.name === use)
            )
              guarded = trace(use, seen)
          })
          if (guarded) return guarded
        }
        return
      }
      if (ts.isArrayLiteralExpression(parent)) {
        if (ts.isCallExpression(parent.parent) && callName(parent.parent) === "all")
          tupleIndex = parent.elements.findIndex((item) => item === node)
        continue
      }
      if (ts.isCallExpression(parent)) {
        const name = callName(parent)
        if (name === catalogGuards.get(path)) return parent
        if (parent.expression === node && /^(?:filter|flatMap|find|some)$/.test(name)) {
          if (parent.arguments.some((arg) => predicateCalls(arg))) return parent
          continue
        }
        if (parent.expression === node && /^(?:map|toSorted|slice)$/.test(name)) continue
        // The CLI's Effect-based auth request pipes the result through Effect.map before exposing the list.
        if (
          name === "pipe" &&
          parent.expression === node &&
          path === "packages/cli/src/commands/handlers/auth/shared.ts"
        ) {
          return parent.arguments.some((arg) => predicateCalls(arg)) ? parent : undefined
        }
        if (
          !(parent.expression === node && name === "pipe") &&
          !/^(?:all|promise|request|normalizeProviderList)$/.test(name)
        )
          return
        continue
      }
      if (
        ts.isStatement(parent) ||
        ts.isBlock(parent) ||
        (ts.isBinaryExpression(parent) && parent.operatorToken.kind !== ts.SyntaxKind.QuestionQuestionToken)
      )
        return
    }
  }
}

function grepFiles(pattern: string, scope: string[]) {
  return paths(run(["git", "grep", "--untracked", "-IlzE", "-e", pattern, "--", ...scope], { allow: [0, 1] }).stdout)
}

export async function desktopBoundary(cwd = root) {
  const workspace = join(cwd, "packages/desktop")
  const script = "scripts/guardrails/fork-boundary.mjs"
  if (!(await Bun.file(join(workspace, script)).exists())) return [`packages/desktop/${script}: missing fork boundary`]
  const result = Bun.spawnSync([process.execPath, script], { cwd: workspace, stdin: "ignore" })
  return result.exitCode === 0
    ? []
    : [`packages/desktop/${script}: fork boundary failed\n${result.stderr.toString().trim()}`]
}

const forkBranch = "github.repository == 'shuv1337/shuvcode' && github.ref == 'refs/heads/integration-v2'"
const releaseGuard = `${forkBranch} && (github.event_name == 'workflow_dispatch' || github.event_name == 'workflow_call')`

export function desktopReleaseWired(text: string, publish: string) {
  const workflow = Bun.YAML.parse(text)
  const job = workflow?.jobs?.["build-desktop"]
  const plan = workflow?.jobs?.plan
  const pr = workflow?.jobs?.["verify-desktop"]
  const nomac = workflow?.jobs?.["build-darwin-release"]
  const staging = job?.steps?.find((step: { run?: string }) =>
    step.run?.includes("bun packages/cli/script/desktop-release.ts --target="),
  )
  const release = Bun.YAML.parse(publish)
  const desktop = release?.jobs?.["build-desktop"]
  const verified = ["stage-npm", "publish"].every((name) => {
    const job = release?.jobs?.[name]
    return (
      job?.needs?.includes("build-desktop") &&
      job.steps?.some(
        (step: { run?: string; if?: string; "continue-on-error"?: boolean }) =>
          step.run?.includes("bun packages/cli/script/desktop-release.ts --verify=") &&
          !step.run.includes("--targets") &&
          step.if === "needs.build-desktop.outputs.enabled == 'true'" &&
          !step["continue-on-error"],
      )
    )
  })
  return (
    release?.on?.workflow_dispatch?.inputs?.desktop?.default === true &&
    desktop?.uses === "./.github/workflows/desktop.yml" &&
    desktop.if === releaseGuard &&
    desktop.secrets === "inherit" &&
    desktop.with?.build === "${{ inputs.desktop }}" &&
    desktop.with?.channel === "${{ inputs.channel || 'latest' }}" &&
    verified &&
    workflow?.on?.workflow_call?.inputs?.build?.default === true &&
    workflow.on.workflow_call.outputs?.enabled?.value === "${{ jobs.plan.outputs.enabled }}" &&
    plan?.if === "github.repository == 'shuv1337/shuvcode'" &&
    plan.outputs?.enabled === "${{ steps.plan.outputs.enabled }}" &&
    job?.needs?.includes("plan") &&
    pr?.if === "github.repository == 'shuv1337/shuvcode' && github.event_name == 'pull_request'" &&
    pr.needs?.join?.() === "build-desktop" &&
    !pr["continue-on-error"] &&
    pr.steps?.some(
      (step: SigningStep) =>
        step.run?.includes("bun packages/cli/script/desktop-release.ts --verify=") &&
        step.run.trimEnd().endsWith("--targets=linux-x64,linux-arm64,windows-x64") &&
        !step.if &&
        !step["continue-on-error"],
    ) &&
    nomac?.needs?.includes("plan") === true &&
    !nomac["continue-on-error"] &&
    nomac.steps?.some(
      (step: SigningStep) =>
        step.run?.includes(".github/scripts/desktop-macos.sh --nomac") && !step.if && !step["continue-on-error"],
    ) &&
    nomac.steps.some(
      (step: SigningStep) =>
        step.uses?.startsWith("actions/upload-artifact@") &&
        step.with?.name === "shuvcode-desktop-darwin-arm64" &&
        step.with.path === "desktop-staged" &&
        !step.if &&
        !step["continue-on-error"],
    ) &&
    job.strategy?.matrix?.include
      ?.map((row: { target: string }) => row.target)
      .sort()
      .join() === "linux-arm64,linux-x64,windows-x64" &&
    job.strategy.matrix.include.some(
      (row: { target: string; os: string; arch: string; runner: string }) =>
        row.target === "windows-x64" && row.os === "windows" && row.arch === "x64" && row.runner === "windows-2025",
    ) &&
    job.steps?.some(
      (step: SigningStep) =>
        step.if === "matrix.os == 'windows'" &&
        step.run?.includes("apps/installer/scripts/package.ps1") &&
        step.run.includes("-Arch x64 -Profile release-thin"),
    ) &&
    job.steps?.some(
      (step: SigningStep) =>
        step.with?.name === "win-desktop-stage-x64" &&
        step.uses?.startsWith("actions/upload-artifact@") &&
        step.if ===
          "matrix.os == 'windows' && (github.event_name == 'workflow_call' || github.event_name == 'workflow_dispatch')",
    ) &&
    job.if === "github.repository == 'shuv1337/shuvcode' && needs.plan.outputs.enabled == 'true'" &&
    !job["continue-on-error"] &&
    staging?.run?.includes("--packed=") === true &&
    staging.run.includes("--outdir=") &&
    !staging.if &&
    !staging["continue-on-error"]
  )
}

type SigningStep = {
  id?: string
  uses?: string
  run?: string
  if?: string
  env?: Record<string, string>
  with?: {
    ref?: string
    name?: string
    path?: string
    pattern?: string
    "persist-credentials"?: boolean
    "sparse-checkout"?: string
  }
  "continue-on-error"?: boolean
}

function windowsSigningPinned(steps: SigningStep[], script: string) {
  const login = steps.findIndex((step) => step.uses?.startsWith("azure/login@"))
  if (steps[login]?.uses !== "azure/login@a641126d1b8aa4d1fa005f4f92df94a3a4c4c906") return false
  const install = steps.findIndex((step) => step.run?.includes("Install-Module TrustedSigning"))
  if (install < 0 || install >= login || steps[install]["continue-on-error"]) return false

  const setup = steps[install].run ?? ""
  const signature = setup.indexOf("Get-AuthenticodeSignature -LiteralPath $catalog")
  const validation = setup.indexOf("Test-FileCatalog")
  const pinned = "Import-Module TrustedSigning -RequiredVersion 0.5.8"
  if (signature < 0 || validation <= signature || setup.indexOf(pinned) <= validation) return false
  if (!setup.includes("$signature.Status -ne 'Valid'") || !setup.includes("$validation.Status -ne 'Valid'"))
    return false
  if (!setup.includes("CN=Microsoft Corporation")) return false

  // Each signing step starts a new PowerShell process. Pin its import independently of the installer.
  const runs = steps.map((step) => step.run ?? "")
  const signing = script || runs.slice(login + 1).find((run) => run.includes("Invoke-TrustedSigning"))
  if (!signing?.includes(pinned)) return false
  const commands = [...runs, script].join("\n").match(/\b(?:Install|Import)-Module\s+TrustedSigning\b[^\n]*/gi) ?? []
  return (
    commands.filter((line) => /^Install-/i.test(line)).length === 1 &&
    commands.every((line) => / -RequiredVersion 0\.5\.8(?:\s|$)/.test(line))
  )
}

function unprivileged(job: { permissions?: { contents?: string } }) {
  return (
    job?.permissions?.contents === "read" &&
    Object.keys(job.permissions).length === 1 &&
    !/"(?:environment|secrets)":|"id-token":"write"|"permissions":"write-all"|\bsecrets\s*(?:\.|\[)/i.test(
      JSON.stringify(job),
    )
  )
}

export async function signingScripts() {
  const read = (name: string) =>
    Bun.file(join(root, `.github/scripts/${name}.ps1`))
      .text()
      .catch(() => "")
  const [cli, inner, setup, common] = await Promise.all([
    read("sign-windows-cli"),
    read("sign-desktop-windows-inner"),
    read("sign-desktop-windows-setup"),
    read("desktop-windows"),
  ])
  return { cli, inner, setup, common }
}

export function signingBoundaryWired(
  desktop: string,
  smoke: string,
  publish: string,
  scripts: Awaited<ReturnType<typeof signingScripts>>,
) {
  const packaging = Bun.YAML.parse(desktop)
  const nomac = packaging.jobs?.["build-darwin-release"]
  const run = nomac?.steps?.find((step: SigningStep) => step.run?.includes("nomac run --drive shuvcode-desktop"))
  if (
    nomac?.if !== `${releaseGuard} && needs.plan.outputs.enabled == 'true'` ||
    nomac.environment !== "fork-release" ||
    nomac["runs-on"] !== "ubuntu-24.04" ||
    !nomac.steps?.some(
      (step: SigningStep) =>
        step.uses?.startsWith("actions/checkout@") &&
        step.with?.ref === "${{ github.sha }}" &&
        step.with["persist-credentials"] === false,
    ) ||
    run?.env?.NOMAC_API_KEY !== "${{ secrets.NOMAC_API_KEY }}" ||
    !run.run.includes('if [ -z "${NOMAC_API_KEY:-}" ]; then') ||
    !run.run.includes("--timeout 2400 --pull desktop-staged --") ||
    !run.run.includes(".github/scripts/desktop-macos.sh --nomac")
  )
    return false
  // Exempt only this step. Mutating the env map would also hide secret use through YAML aliases.
  packaging.jobs["build-darwin-release"] = {
    ...nomac,
    environment: undefined,
    steps: nomac.steps.with(nomac.steps.indexOf(run), { ...run, env: { ...run.env, NOMAC_API_KEY: undefined } }),
  }
  if (
    !unprivileged(packaging) ||
    Object.keys(packaging.jobs ?? {}).some(
      (name) => packaging.jobs[name].permissions && !unprivileged(packaging.jobs[name]),
    )
  )
    return false

  const fixture = Bun.YAML.parse(smoke)
  const release = Bun.YAML.parse(publish)
  for (const workflow of [fixture, release]) {
    if (Object.keys(workflow?.on ?? {}).join() !== "workflow_dispatch") return false
    if (workflow.permissions?.contents !== "read" || Object.keys(workflow.permissions).length !== 1) return false
  }

  const gate = release.jobs?.["check-macos-signing"]
  const windows = release.jobs?.["sign-cli-windows"]
  const mac = release.jobs?.["sign-desktop-macos"]
  const inner = release.jobs?.["sign-desktop-windows-inner"]
  const pack = release.jobs?.["pack-desktop-windows-setup"]
  const setup = release.jobs?.["sign-desktop-windows-setup"]
  const enabled = `${releaseGuard} && needs.build-desktop.outputs.enabled == 'true'`
  const repack = (guard: string) =>
    `!failure() && !cancelled() && ${guard} && needs.build-desktop.outputs.enabled == 'true' && needs.sign-desktop-windows-inner.outputs.signed == 'true'`
  const builds = /\bcargo\b|\bbun\s+install\b|setup-bun/i
  if (
    inner?.if !== enabled ||
    inner.needs?.join?.() !== "build-desktop" ||
    pack?.if !== repack(forkBranch) ||
    pack.needs?.join?.() !== "build-desktop,sign-desktop-windows-inner" ||
    pack["runs-on"] !== "windows-2025" ||
    !unprivileged(pack) ||
    pack["continue-on-error"] ||
    !pack.steps?.some((step: SigningStep) => step.with?.name === "win-desktop-inner-signed-x64") ||
    !pack.steps.some((step: SigningStep) => step.run?.includes("Assert-Checksum")) ||
    !pack.steps.some((step: SigningStep) => step.run?.includes("package.ps1") && step.run.includes("-Payload")) ||
    !pack.steps.some((step: SigningStep) => step.with?.name === "win-desktop-setup-unsigned-x64") ||
    setup?.if !== `${repack(releaseGuard)} && needs.pack-desktop-windows-setup.result == 'success'` ||
    setup.needs?.join?.() !== "build-desktop,sign-desktop-windows-inner,pack-desktop-windows-setup"
  )
    return false
  if (Object.keys(fixture.jobs ?? {}).join() !== "signing") return false
  for (const job of [fixture.jobs.signing, windows, gate, mac, inner, setup]) {
    if (job?.environment !== "fork-release" || job["continue-on-error"]) return false
    if (builds.test(JSON.stringify(job))) return false
    if (job.permissions?.contents !== "read") return false
    if (job === gate) {
      if (
        job["runs-on"] !== "ubuntu-24.04" ||
        Object.keys(job.permissions).length !== 1 ||
        job.if !== enabled ||
        job.needs?.join?.() !== "build-desktop" ||
        job.outputs?.signed !== "${{ steps.gate.outputs.signed }}" ||
        job.steps?.[0]?.env?.APPLE_SIGNING_RELEASE_ENABLED !== "${{ vars.APPLE_SIGNING_RELEASE_ENABLED }}" ||
        /\bsecrets\b/i.test(JSON.stringify(job))
      )
        return false
      continue
    }
    if (job === mac) {
      if (job["runs-on"] !== "macos-15" || Object.keys(job.permissions).length !== 1) return false
      if (job.if !== `${enabled} && needs.check-macos-signing.outputs.signed == 'true'`) return false
      continue
    }
    if (job !== inner && job !== setup && job.if !== releaseGuard) return false
    if (job["runs-on"] !== "windows-2025") return false
    if (job.permissions["id-token"] !== "write" || Object.keys(job.permissions).length !== 2) return false
  }
  if (
    !Array.isArray(windows.needs) ||
    !windows.needs.includes("build-cli") ||
    !windows.needs.includes("build-node-cli")
  )
    return false
  if (mac.needs?.join?.() !== "build-desktop,check-macos-signing") return false
  for (const name of Object.keys(release.jobs)) {
    if (
      [
        "sign-cli-windows",
        "check-macos-signing",
        "sign-desktop-macos",
        "sign-desktop-windows-inner",
        "sign-desktop-windows-setup",
      ].includes(name)
    )
      continue
    const environment = release.jobs[name].environment
    if (String(environment?.name ?? environment).toLowerCase() === "fork-release") return false
  }
  for (const job of [windows, mac, inner, setup, pack]) {
    const checkouts = job.steps?.filter((step: SigningStep) => step.uses?.startsWith("actions/checkout@"))
    if (!checkouts?.length || checkouts.some((step: SigningStep) => step.with?.["persist-credentials"] !== false))
      return false
  }
  if (
    !scripts.cli ||
    !windowsSigningPinned(windows.steps, scripts.cli) ||
    !windowsSigningPinned(fixture.jobs.signing.steps ?? [], "")
  )
    return false

  for (const [job, kind, input, output] of [
    [inner, "inner", "win-desktop-stage-x64", "win-desktop-inner-signed-x64"],
    [setup, "setup", "win-desktop-setup-unsigned-x64", "shuvcode-desktop-signed-windows-x64"],
  ] as const) {
    const steps: SigningStep[] = job.steps
    const script = scripts[kind]
    const cleanup = script.search(/^Clear-SigningSession\s*$/m)
    const smoke = script.search(kind === "inner" ? /^Assert-DesktopVersion\s/m : /^& \$finalSetup\s/m)
    const gate = steps[0]
    if (
      job.outputs?.signed !== "${{ steps.gate.outputs.signed }}" ||
      gate?.id !== "gate" ||
      gate.if ||
      !gate.run?.includes("$gate -cne 'true'") ||
      !gate.run.includes("$gate -cin '', 'false'") ||
      !gate.run.includes("Missing $name") ||
      !gate.run.includes("$env:GITHUB_JOB -ceq 'sign-desktop-windows-setup'") ||
      steps.some((step) => step["continue-on-error"]) ||
      steps.slice(1, -1).some((step) => step.if !== "steps.gate.outputs.signed == 'true'") ||
      steps.at(-1)?.if !== "always()" ||
      !steps.some((step) => step.with?.["sparse-checkout"] === "/.github/scripts/") ||
      !steps.some((step) => step.uses?.startsWith("actions/download-artifact@") && step.with?.name === input) ||
      !steps.some((step) => step.uses?.startsWith("actions/upload-artifact@") && step.with?.name === output) ||
      !steps.some((step) => step.run === `./.github/scripts/sign-desktop-windows-${kind}.ps1`) ||
      !windowsSigningPinned(steps, `${script}\n${scripts.common}`) ||
      !script.includes("Sign-DesktopFile") ||
      cleanup < 0 ||
      smoke <= cleanup ||
      !scripts.common.includes("Invoke-TrustedSigning") ||
      builds.test(`${script}\n${scripts.common}`)
    )
      return false
  }

  // Match the whole condition: an `always() ||` prefix would still contain every required clause.
  const signed = (id: string) => `(needs.${id}.outputs.signed == 'true' || needs.${id}.outputs.signed == 'false')`
  return ["stage-npm", "publish"].every((name) => {
    const job = release.jobs[name]
    const required = [
      ...(name === "publish" ? ["stage-npm", "smoke-npm"] : []),
      "build-cli",
      "build-node-cli",
      "build-desktop",
      "sign-cli-windows",
    ]
    const desktopJobs = [
      "check-macos-signing",
      "sign-desktop-macos",
      "sign-desktop-windows-inner",
      "pack-desktop-windows-setup",
      "sign-desktop-windows-setup",
    ]
    if (!Array.isArray(job?.needs) || ![...required, ...desktopJobs].every((id) => job.needs.includes(id))) return false
    const condition = [
      "!failure() && !cancelled() && github.repository == 'shuv1337/shuvcode'",
      ...required.map((id) => `needs.${id}.result == 'success'`),
      signed("sign-cli-windows"),
      "(needs.build-desktop.outputs.enabled == 'false' || (needs.build-desktop.outputs.enabled == 'true'",
      "needs.check-macos-signing.result == 'success'",
      "((needs.check-macos-signing.outputs.signed == 'false' && needs.sign-desktop-macos.result == 'skipped') || " +
        "(needs.check-macos-signing.outputs.signed == 'true' && needs.sign-desktop-macos.result == 'success'))",
      "needs.sign-desktop-windows-inner.result == 'success'",
      "(needs.sign-desktop-windows-inner.outputs.signed == 'false' || (needs.sign-desktop-windows-inner.outputs.signed == 'true'",
      "needs.pack-desktop-windows-setup.result == 'success'",
      "needs.sign-desktop-windows-setup.result == 'success'",
      "needs.sign-desktop-windows-setup.outputs.signed == 'true'))))",
    ].join(" && ")
    if (job.if !== condition) return false
    const downloads: SigningStep[] = job.steps?.filter(
      (step: SigningStep) =>
        step.uses?.startsWith("actions/download-artifact@") && step.with?.path === "${{ runner.temp }}/release-assets",
    )
    if (downloads?.length !== 5 || !downloads.some((step) => step.with?.pattern === "shuvcode-desktop-linux-*"))
      return false
    return [
      ["darwin-arm64", "check-macos-signing"],
      ["windows-x64", "sign-desktop-windows-inner"],
    ].every(([target, signer]) =>
      [true, false].every((signed) =>
        downloads.some(
          (step) =>
            !step["continue-on-error"] &&
            step.with?.name === `shuvcode-desktop-${signed ? "signed-" : ""}${target}` &&
            step.if ===
              `needs.build-desktop.outputs.enabled == 'true' && needs.${signer}.outputs.signed == '${signed}'`,
        ),
      ),
    )
  })
}

async function gate(since: string) {
  const failures: string[] = []
  for (const file of ["Cargo.toml", "Cargo.lock", "apps/desktop/Cargo.toml", "scripts/guardrails/run.mjs"]) {
    if (!(await Bun.file(join(root, "packages/desktop", file)).exists())) {
      failures.push(`packages/desktop/${file}: missing Rune workspace marker`)
    }
  }
  const [desktop, smoke, publish] = await Promise.all(
    ["desktop", "windows-signing-smoke", "publish"].map(async (name) => {
      const file = Bun.file(join(root, `.github/workflows/${name}.yml`))
      return (await file.exists()) ? file.text() : ""
    }),
  )
  if (!desktop || !publish || !desktopReleaseWired(desktop, publish))
    failures.push(".github/workflows: fork Desktop packaging and staging must gate stable publishing")
  if (!desktop || !smoke || !publish || !signingBoundaryWired(desktop, smoke, publish, await signingScripts()))
    failures.push(
      ".github/workflows: keep Desktop PRs unprivileged and require fork-only manual signing before publishing",
    )
  failures.push(...(await desktopBoundary()))
  for (const path of new Set(fileChecks.map(([path]) => path))) {
    const file = Bun.file(join(root, path))
    failures.push(
      ...invariantViolations(path, (await file.exists()) ? await file.text() : "").map(
        (reason) => `${path}: ${reason}`,
      ),
    )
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

  const sources = ["cli", "client", "sdk", "tui"].flatMap((pkg) =>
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
  for (const path of new Set([...catalogFiles, ...guardDefinitions.keys()])) {
    const file = Bun.file(join(root, path))
    failures.push(
      ...catalogViolations(path, (await file.exists()) ? await file.text() : "").map((reason) => `${path}:${reason}`),
    )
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
    "packages/desktop",
    ...shipped,
  ])) {
    failures.push(`${path}: upstream curl installer`)
  }
  for (const path of grepFiles(
    String.raw`(~|\$\{?HOME\}?)/["']?\.opencode(/|["'])|["']\.opencode/(bin|desktop-ssh)|["']\.opencode["'],[[:space:]]*["'](bin|desktop-ssh)|homedir\(\),[[:space:]]*["']\.opencode["']`,
    ["packages/desktop", "packages/cli", ...shipped],
  )) {
    failures.push(`${path}: remote install uses the upstream home directory`)
  }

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
  const linesByPath = new Map<string, Set<number>>()
  for (const line of addedLines(since, copyPaths)) {
    const lines = linesByPath.get(line.path) ?? new Set<number>()
    lines.add(line.number)
    linesByPath.set(line.path, lines)
  }
  for (const path of paths(git("ls-files", "--others", "--exclude-standard", "-z", "--", ...copyPaths))) {
    linesByPath.set(path, new Set())
  }
  for (const [path, lines] of linesByPath) {
    for (const line of brandViolations(path, await Bun.file(join(root, path)).text(), lines.size ? lines : undefined)) {
      failures.push(`${path}:${line}: upstream app name`)
    }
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
  const changed = new Map<string, Set<number>>()
  for (const line of addedLines(since, [])) {
    const lines = changed.get(line.path) ?? new Set<number>()
    lines.add(line.number)
    changed.set(line.path, lines)
  }
  if (!changed.size) return { status: "passed (no added lines)", findings: [] }
  const temporary = process.platform === "win32" ? join(root, "node_modules", ".cache") : "/tmp/shuvcode"
  mkdirSync(temporary, { recursive: true })
  const directory = mkdtempSync(join(temporary, "sync-preflight-"))
  try {
    const config = [".gitleaks.toml", ".gitleaksignore"].filter((path) => Bun.file(join(root, path)).size > 0)
    const exportPaths = new Set([...changed.keys(), ...config])
    const archive = Bun.spawn(["tar", "-cf", "-", "--no-recursion", "--null", "-T", "-"], {
      cwd: root,
      stdin: Buffer.from(`${[...exportPaths].join("\0")}\0`),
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
    const findings = report.filter((finding) =>
      [...(changed.get(finding.File) ?? [])].some((line) => line >= finding.StartLine && line <= finding.EndLine),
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
  ["packages/core/src/session/execution", "packages/core/test/session-execution.test.ts"],
  ["packages/core/src/session/model-request", "packages/core/test/session-model-request.test.ts"],
  ["packages/core/src/session/projector", "packages/core/test/session-projector.test.ts"],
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
  const tests = new Set(paths(git("ls-files", "-z", "--", "*.test.ts", "*.test.tsx", "*.spec.ts")))
  const pkgName = (path: string) => {
    const pkg = /^(?:packages\/(?:plugins\/|data\/)?|services\/)[^/]+/.exec(path)?.[0]
    return pkg && workspaces.has(pkg) ? pkg : undefined
  }
  const related = relatedTests.flatMap(([prefix, test]) =>
    touched.some((path) => path.startsWith(prefix)) || conflicts.some((path) => path.startsWith(prefix)) ? [test] : [],
  )
  const selected = new Map<string, string[]>()
  for (const test of new Set([
    ...conflicts.filter((path) => /\.(?:test\.tsx?|spec\.ts)$/.test(path)),
    ...related.filter((path) => tests.has(path)),
  ])) {
    const pkg = pkgName(test)
    if (!pkg || pkg === "packages/cli-rs") continue
    const kind = test.includes("/component-tests/") ? "component" : test.includes("/e2e/") ? "e2e" : "unit"
    if (kind === "unit" && test.endsWith(".spec.ts")) continue
    const key = `${pkg}:${kind}`
    const files = selected.get(key) ?? []
    selected.set(key, [...files, test])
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
      target: { type: "string" },
      since: { type: "string" },
      json: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  }).values
  if (args.help) {
    console.log(`Usage: bun run sync:preflight [--gate | --apply | --target <ref>] [--since <ref>] [--json <file>]
Default: fetch fork and upstream refs, preview conflicts, and gate the working tree.
--target: preview an already-fetched tag by name (e.g. v2.5.1) or full ref (${upstreamTags}/v2.5.1).
          Fetches origin without tags and skips the upstream fetch.
--gate: gate the working tree without fetching or previewing a merge.
--apply: stage mechanical resolutions in a single-target merge already in progress.
--since: base commit for the added-line brand and gitleaks checks (default: ${fork}).
Tests: cd script && bun test`)
    return
  }
  if (args.apply && args.gate) throw new Error("Choose --apply or --gate")
  if (args.target !== undefined && (args.apply || args.gate)) {
    throw new Error("--target is only for preview; use it without --apply or --gate")
  }
  const pinned = args.target === undefined ? undefined : pinnedTarget(args.target)
  const mergeHead = args.apply
    ? run(["git", "rev-parse", "--verify", "--quiet", "MERGE_HEAD"], { allow: [0, 1] }).stdout.trim()
    : undefined
  if (args.apply && !mergeHead) throw new Error("--apply requires an in-progress merge (MERGE_HEAD)")
  if (!args.gate && !args.apply) {
    if (!pinned) git("fetch", "--quiet", "--prune", "--no-tags", "upstream", "dev", `+refs/tags/*:${upstreamTags}/*`)
    git("fetch", "--quiet", "--prune", "--no-tags", "origin")
  }
  const base = git("rev-parse", "--verify", "--end-of-options", `${args.since ?? fork}^{commit}`).trim()
  const planned = args.gate || mergeHead ? undefined : preview(git("rev-parse", fork).trim(), pinned)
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
