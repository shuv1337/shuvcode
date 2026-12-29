- After changing the public Protocol or Server `HttpApi`, run `bun run generate` from `packages/client` to regenerate the Protocol OpenAPI document and API skill before the TypeScript and Rust clients (Rust generation requires `rustfmt`). Do not edit generated files directly.
- When adding or changing public `HttpApi` routes, check whether they belong in `CodeModeApi.allowed` (`packages/core/src/codemode/api.ts`) and run `bun run generate:api-skill` from `packages/core` (`bun run generate` in `packages/protocol` runs it too).
- Keep `@opencode/ai` (`packages/ai`) and `opencode-ai` (`packages/ai-rs`) in sync at all times; see `packages/ai/AGENTS.md` and `packages/ai-rs/AGENTS.md`.
- Keep runtime dependencies directed from Schema to Core and Protocol, then from Core and Protocol to Server. Client runtime code may depend on Schema and Protocol but never Core or Server; `sdk` composes Client, Core, and Server.
- Current implementation changes belong in `packages/core`, `packages/cli`, `packages/server`, `packages/protocol`, `packages/schema`, and related generated client surfaces when required.
- This repository does not use Changesets. Do not add `.changeset` files; follow the existing release workflow instead.
- The default branch in this repo is `integration-v2` (`origin/integration-v2` on `shuv1337/shuvcode`). Upstream OpenCode V2 development happens on `dev`, the default branch of `anomalyco/opencode` (`upstream/dev`). Upstream promoted V2 to `dev` in `5caf1f9f6f`; `upstream/v2` stopped at `4617210822` (2026-10-10) and is no longer a sync source. There is no `origin/v2`.
- Default new branches and worktrees to `integration-v2`, or `origin/integration-v2` when the local `integration-v2` ref is unavailable, and default pull requests to target `integration-v2` on `origin`, not `upstream`. Use another base or target branch when the requester explicitly instructs it.
- Local `main` ref may not exist; use `integration-v2` or `origin/integration-v2` for diffs. Use `upstream/dev` to compare with or sync from upstream. If upstream moves V2 work again, confirm the current default with `git ls-remote --symref upstream HEAD` before syncing.
- Before syncing `upstream/dev` into `integration-v2`, run `git fetch upstream dev` and refresh fork refs with `git fetch --prune origin`. Choose `base=integration-v2` when `git show-ref --verify --quiet refs/heads/integration-v2` succeeds, otherwise `base=origin/integration-v2`; verify the chosen base matches the refreshed default before continuing. Inventory local branches with `git branch --no-merged "$base"` and fork remote-tracking branches with `git for-each-ref --no-merged="$base" --format='%(refname:short)' refs/remotes/origin/`. Exclude `upstream/*` from this fork inventory.
- Never fetch upstream tags in bulk (`git fetch --tags upstream`, `git fetch --multiple origin upstream --tags`): the fork and upstream share historical tag names that point at different commits, so the fetch fails with `would clobber existing tag`, and forcing it overwrites fork tags. Fetch the one upstream release tag a sync needs into a remote namespace, for example `git fetch --no-tags upstream "+refs/tags/v2.5.0:refs/remotes/upstream/tags/v2.5.0"`, and refer to it as `upstream/tags/v2.5.0`.
- For a pinned `sync:preflight` preview, fetch the single tag into preflight's private namespace, for example `git fetch --no-tags upstream "+refs/tags/v2.5.1:refs/sync-preflight/upstream-tags/v2.5.1"`. Then run `bun run sync:preflight --target v2.5.1` or pass `--target refs/sync-preflight/upstream-tags/v2.5.1`. `--target` does not read `upstream/tags/*`. Pinned preview skips the upstream fetch and still fetches from `origin` without tags. Run `--apply` or `--gate` separately.
- Review each unmerged fork branch's unique changes and PR status, distinguishing intentionally open work from fixes missing from the default. Record an explicit disposition for each: already landed by an equivalent change (with its reference), intentionally open and preserved across the sync (with its PR or work reference), a missing fix to reconcile before syncing, or obsolete work with a recorded decision. Do not automatically merge or delete every unmerged branch; landing or discarding work still requires authorization.
- Title sync PRs `chore(sync): ...` and release-prep PRs `chore(release): ...`, or add the `upstream-sync` label. Either one makes `test.yml` run its `unit` and `e2e` jobs on the PR, the same suite that gates `publish.yml`. Both must pass before merge; a failure that also fails on `integration-v2` needs a recorded disposition, not a silent merge. Other PRs get only `typecheck.yml`; add the `full-tests` label to run the full suite on risky ones, such as CI, build, or cross-package runtime changes. Any PR event restarts a gated PR's suite, including description edits and new labels; batch those edits while the suite runs.
- When a pull request changes more than 300 files, fetch it (`git fetch origin pull/<number>/head`) and review the complete change with `git diff <base>...FETCH_HEAD`. GitHub's diff endpoint returns HTTP 406 past that cap, so `gh pr diff` and Plannotator `--no-local` omit file hunks. Inspect how a merge commit resolved conflicts with `git show --remerge-diff <merge-commit>` (`git log` accepts the same option).

## Shuvcode Fork

This tree is the Shuvcode fork of upstream OpenCode V2, rebuilt from a pinned
upstream commit. `PLAN-fresh-v2-rewrite.md` is the map; do not undo these
identity facts when merging or refactoring:

- Package and binary are `shuvcode` (`packages/cli/package.json`); there is no
  `opencode` or `opencode2` bin. Internal imports stay `@opencode/*`.
- Versions are always `<upstream base>-shuv.<n>` (`packages/script/src/version.ts`).
  Never publish a bare upstream version under `shuvcode`.
- `Global.app` is `shuvcode`: XDG roots are `~/.config/shuvcode`,
  `~/.local/share/shuvcode`, `~/.local/state/shuvcode`, `~/.cache/shuvcode`.
  File names inside them (`opencode.json`, `opencode.db`, project `.opencode/`)
  are formats, not identity, and stay as upstream.
- Default service port is `0x1337` (`0x1338` for the `local` channel).
- Updates come from npm dist-tags on `shuvcode` / `shuvcode-node`; there is no
  curl installer and no `opencode.ai` update service.
- Publishing is guarded to `shuv1337/shuvcode` and CLI packages only
  (`packages/cli/script/publish.ts`); OpenCode infra trees (`packages/console`,
  `packages/data`, `services/*`, enterprise) stay in the repo but
  are outside fork CI and publish. Upstream relocated stats to `packages/data`,
  the API worker to `services/legacy`, and V1 web docs to `services/site`.
- Releases are dispatched with `./script/release.ts <version>`, which runs
  `publish.yml` on `shuv1337/shuvcode` from `integration-v2` with its
  `version`, `channel` and `desktop` inputs; `--print` shows the
  `gh workflow run` command without dispatching. Keep this fork version of the
  script when merging `upstream/dev`; upstream's version dispatches upstream's
  release workflow from `dev`.
- During the Rune cutover `packages/desktop` carries the fork deltas over `9898e5b273`.
  Keep its `scripts/guardrails/fork-boundary.mjs` passing on every sync.
  Stable releases with Desktop enabled run the native packaging matrix in
  `.github/workflows/desktop.yml` and verify its assets before npm staging.
  Keep the default enabled and reserve `desktop=false` for emergency CLI
  releases. Both CLI runtimes embed the Rune Web artifact verified by `test.yml`.
- Host deploys from a jj merge or other detached working copy must set
  `OPENCODE_CHANNEL=integration-v2` before `bun run --cwd packages/cli build`.
  `git branch --show-current` is empty there, and a merge working copy has no
  single bookmark, so channel inference can be ambiguous or unavailable. The
  build fails closed in that case; the explicit channel pins the intended
  database and service identity.
- The upstream Claude Agent SDK provider stays on disk
  (`packages/core/src/plugin/provider/claude-agent/**` and its tests, plus the
  optional `@anthropic-ai/claude-agent-sdk` peer and `#claude-agent-sdk`
  alias) so later syncs do not resurrect a deleted tree. It is not a Shuvcode
  provider. The guarantee is four layers, not the bundled registry alone:
  `ProviderPlugins` does not load it, `ConfigProviderPlugin` skips provider
  ids `claude-agent` and `opencode.provider.claude-agent`, `Identity.providers`
  in `packages/core/src/identity.ts` filters those ids when creating integrations
  from config, and every client list of integrations, providers, or models
  filters them too. Use `isHiddenProvider` from `@opencode/util/hidden-provider`
  for every new config-driven integration or provider creation path and every
  new list surface. Do not register `ClaudeAgentPlugin` or `make(...)`.
  Anthropic in the product is `@shuvcode/claude-plugin` (`ClaudePlugin`).
  When merging `upstream/dev`, drop any reintroduced registration, config path,
  or user-facing surface for that provider.

## Live V2 TUI Testing

- Run `bun run dev:live` from a development worktree to test its TUI against the currently elected `shuvcode` background server and live sessions.
- Pass a directory after the script when needed, for example `bun run dev:live /path/to/project`.
- The script discovers the server with `shuvcode service status`, injects its private local credential from `shuvcode service get password`, and uses the `dev` TUI storage channel so tabs and other client-local state match the installed client.
- Prefer `dev:live` over plain `bun run dev` for this workflow. An implicit managed-service connection may replace the live server when the worktree client version differs; explicit `--server` warns and continues without replacing it.
- For an isolated server instead (`shuvcode serve` or `bun run dev serve` with a temporary `HOME` and `XDG_*`), also unset `OPENCODE_CONFIG_DIR`, for example `env -u OPENCODE_CONFIG_DIR HOME="$tmp" XDG_CONFIG_HOME="$tmp/config" ... shuvcode serve`. Agent shells export it as `~/.config/shuvcode`, and it takes precedence over `HOME` and `XDG_CONFIG_HOME`, so without it the isolated server loads the real user config.

## Desktop (OpenCode Rune)

- `packages/desktop` is a self-contained Rust/Rune Cargo workspace (native desktop app, WebGPU browser app, Windows installer, and shared Rune crates) with its own `Cargo.toml`, `Cargo.lock`, `AGENTS.md`, `ARCHITECTURE.md`, and `scripts/guardrails.sh` / `scripts/guardrails.ps1`.
- Always run Cargo commands and Rune scripts with working directory set to `packages/desktop` (for example, `cd packages/desktop && cargo run -p opencode-desktop` or `cd packages/desktop && pwsh scripts/guardrails.ps1`). Never pass `--manifest-path packages/desktop/Cargo.toml` from the monorepo root: Rune's `.cargo/config.toml` and workspace scripts expect `packages/desktop` as the current working directory.
- Read `packages/desktop/AGENTS.md` before making changes inside `packages/desktop`.
- Compiling `packages/cli` (`bun run build` / `bun run build:node`) embeds the Rune Web bundle from `packages/desktop/target/web`: build it first with `cd packages/desktop && pwsh scripts/web.ps1 -NoServe`, set `OPENCODE_WEB_DIR` to a prebuilt bundle, or pass `--skip-web-ui` for a headless CLI build.

## V2 TUI Stories

- When a user asks for a TUI story, add a fixture-driven story under `packages/tui/src/feature-plugins/system/storybook` and register it in `index.tsx`.
- Render the real production component rather than a visual copy. Keep submissions and other side effects local to the story so it is safe to explore repeatedly.
- Expose the meaningful state dimensions through story keybindings and list them in `StoryFooter`; include a reset command when combinations can leave the fixture in a confusing state.
- Run a specific story with `OPENCODE_STORY=<story-id> bun run dev:live` from the development worktree, and exercise narrow and wide terminal sizes when layout is relevant.

## TUI Theme Tokens

- Choose theme tokens by semantic role, not by their current color. Do not use raw `theme.hue` values or borrow an unrelated semantic token to achieve a preferred appearance.
- Use `text.feedback` and `background.feedback` only for outcome or status feedback such as errors, warnings, success messages, and informational messages. Use `formfield` states for form-control text, ordinals, and selection markers, and `action` states for actions.
- If the theme does not expose a token for the required semantic role, extend the theme schema, defaults, resolution, and types with that role before using it in a component. Do not repurpose the nearest-looking existing token.
- When changing the public theme token surface, verify the built-in light and dark defaults and the custom-theme fallback path in addition to the affected TUI component.

## Branch Names

Use a short branch name of at most three words, separated by hyphens. Do not use slashes or type prefixes such as `feat/` or `fix/`.

Examples: `session-recovery`, `fix-scroll-state`, `regenerate-sdk`.

## Commits and PR Titles

Use conventional commit-style messages and PR titles: `type(scope): summary`.

Valid types are `feat`, `fix`, `docs`, `chore`, `refactor`, and `test`. Scopes are optional and must be a single `[a-zA-Z0-9-]+` package or area name (for example `core`, `opencode`, `tui`, `desktop`, `ui`, `sdk`, or `plugin`). Do not use comma-separated or multi-package scopes such as `feat(tui,desktop):` — pick the primary package or omit the scope.

Examples: `fix(tui): simplify thinking toggle styling`, `docs: update contributing guide`, `chore(sdk): regenerate types`.

## A/B checks against HEAD

- Copy the committed blob to a temporary file with `git show HEAD:<path>` when comparing a worktree file to HEAD.
- Leave intent-to-add index entries (`git add -N`) out of `git stash push <pathspec>`. That stash can record a tree with a duplicate path entry; pop then aborts and leaves phantom add/delete index entries until `git reset` and `git rm --cached`.

For user-facing `feat`, `fix` and `perf` PRs, add a small looping animated SVG of the change under `### Visual` in the PR body (a `svg` code block, 240×72, for example a dock growing out of the composer or spinners turning in step). Draw with `currentColor` and opacity so it works in light and dark, make the unanimated state a good still (it is shown under reduced motion), animate with CSS or SMIL only, and keep it under 8 KB with no scripts or external references. The desktop beta's "What's new" dialog shows it.

## Pull Requests

- Before opening or updating a PR, load the `pull-request` skill in `.opencode/skills/pull-request`.
- For upstream PRs, use upstream's PR template and issue-link rules. For fork PRs, follow the fork targets and CI rules above.
- Keep each PR focused on one logical change.
- Keep PR descriptions brief: explain the change and how you verified it.
- For UI changes, include before/after screenshots or a short recording when practical.

## Style Guide

### General Principles

- Keep things in one function unless composable or reusable
- Validate unknown values once at the boundary that owns them. Pass typed values inward instead of repeating `typeof value === "object"` and property-existence checks. Do not defensively revalidate values already guaranteed by a schema, constructor, or internal type.
- Do not extract single-use helpers preemptively. Inline the logic at the call site unless the helper is reused, hides a genuinely complex boundary, or has a clear independent name that improves the caller.
- Before adding complexity for a speculative or vanishingly unlikely race or security edge case, explain the concrete failure mode, likelihood, and complexity cost to the user and get their buy-in. Do not silently expand scope for theoretical robustness.
- Avoid `try`/`catch` where possible
- Avoid using the `any` type
- Use Bun APIs when possible, like `Bun.file()`
- Rely on type inference when possible; avoid explicit type annotations or interfaces unless necessary for exports or clarity
- Prefer functional array methods (flatMap, filter, map) over for loops; use type guards on filter to maintain type inference downstream
- In `src/config`, follow the existing self-export pattern at the top of the file (for example `export * as ConfigAgent from "./agent"`) when adding a new config module.
- In Effect generators, bind services to named variables before calling methods. Do not use nested service yields such as `yield* (yield* Foo.Service).bar()`.

Reduce total variable count by inlining when a value is only used once.

```ts
// Good
const journal = await Bun.file(path.join(dir, "journal.json")).json()

// Bad
const journalPath = path.join(dir, "journal.json")
const journal = await Bun.file(journalPath).json()
```

### Destructuring

Avoid unnecessary destructuring. Use dot notation to preserve context.

```ts
// Good
obj.a
obj.b

// Bad
const { a, b } = obj
```

### Imports

- Never alias imports. Do not use `import { foo as bar } from "..."` or renamed imports like `resolve as pathResolve`.
- Never use type-position `import("...")` references such as `Schema.declare<import("@opencode/plugin/effect/plugin").Plugin["effect"]>`. Only when two imports genuinely collide on a name and no other option exists, an aliased type import (`import type { Plugin as PluginDefinition } from "..."`) is permitted as a last resort — still strongly preferred not to.
- Never use star imports. Do not use `import * as Foo from "..."` or `import type * as Foo from "..."`.
- If a namespace-style value is needed, import the module's own exported namespace by name, for example `import { Project } from "@opencode/core/project"`, then reference `Project.ID`.
- Prefer dynamic imports for heavy modules that are only needed in selected code paths, especially in startup-sensitive entrypoints. Destructure dynamic import bindings near the top of the narrowest scope that needs them so they read like normal imports. Avoid inline chains such as `await import("./module").then((mod) => mod.value())` or `(await import("./module")).value()`. Keep branch-specific imports inside the branch that needs them to preserve lazy loading.

### Variables

Prefer `const` over `let`. Use ternaries or early returns instead of reassignment.

```ts
// Good
const foo = condition ? 1 : 2

// Bad
let foo
if (condition) foo = 1
else foo = 2
```

### Control Flow

Avoid `else` statements. Prefer early returns.

```ts
// Good
function foo() {
  if (condition) return 1
  return 2
}

// Bad
function foo() {
  if (condition) return 1
  else return 2
}
```

### Complex Logic

When a function has several validation branches or supporting details, make the main function read as the happy path and move supporting details into small helpers below it.

```ts
// Good
export function loadThing(input: unknown) {
  const config = requireConfig(input)
  const metadata = readMetadata(input)
  return createThing({ config, metadata })
}

function requireConfig(input: unknown) {
  ...
}
```

- Keep helpers close to the code they support, below the main export when that improves readability.
- Do not over-abstract simple expressions into many single-use helpers; extract only when it names a real concept like `requireConfig` or `readMetadata`.
- Do not return `Effect` from helpers unless they actually perform effectful work. Synchronous parsing, validation, and option building should stay synchronous.
- Prefer Effect schema helpers such as `Schema.UnknownFromJsonString` and `Schema.decodeUnknownOption` over manual `JSON.parse` wrapped in `Effect.try` when parsing untrusted JSON strings.
- Add comments for non-obvious constraints and surprising behavior, not for obvious assignments or control flow.

### Schema Definitions (Drizzle)

Use snake_case for field names so column names don't need to be redefined as strings.

```ts
// Good
const table = sqliteTable("session", {
  id: text().primaryKey(),
  project_id: text().notNull(),
  created_at: integer().notNull(),
})

// Bad
const table = sqliteTable("session", {
  id: text("id").primaryKey(),
  projectID: text("project_id").notNull(),
  createdAt: integer("created_at").notNull(),
})
```

### Experimental API

- An experimental endpoint lives at `/api/experimental/<group>/...`, its OpenAPI identifier is `experimental.<group>.<method>`, and it lands in the SDK as `client.experimental.<group>.<method>`. Its description says "Experimental: may change without compatibility guarantees."
- `packages/protocol/test/experimental-identifiers.test.ts` enforces the path and identifier match in both directions; the SDK namespace follows from the path.
- An experimental field or parameter on a stable endpoint goes under an `experimental` key (`experimental.<name>`), the same way config does (`config.experimental.*`).
- New endpoints and new default behaviors start experimental.
- To graduate one, move the route out of `/api/experimental`, drop the `experimental.` prefix, and note it in `CHANGELOG.md`.
- Experimental HTTP routes change without aliases: rename or remove the route, then update the callers.
- A breaking move of shipped SDK or plugin API (including moving it under `experimental`) keeps the old path and type names as deprecated aliases of the new ones until the next minor, each marked `@deprecated` with the replacement and "Removed in the next minor". Generated SDK moves get them from the codegen (`compile(..., { aliases: true })` in `packages/client/script/generate.ts`), not by hand.
- Experimental plugin hooks are named `experimental.*` (`experimental.ws.handshake`).

### Feature Flags

- When you open a PR, decide whether the change needs a flag: new user-visible behavior, risky core changes, and anything not ready to release get one; fixes, refactors, docs and tests do not.
- Gate risky behavior, or behavior that lands over several PRs, with a key and a description in `packages/schema/src/config/flag.ts`, and read it with `Flag.enabled("<key>")` from `@opencode/core/flag`.
- Flags default to on in local and dev builds and off in releases, except `optInOnly` flags (such as `todo`), which require an explicit `OPENCODE_FLAGS=<key>` or `experimental.<key>: true` in every build.
- Say in the PR body which flag guards the change. The reserved switches `OPENCODE_FLAGS=all` and `experimental.all_flags: true` skip opt-in-only flags; use `all,-<key>` or `experimental.<key>: false` to opt out within the respective source.
- Ship a feature by deleting its flag and the checks that read it.

## Testing

- In `packages/core` and `packages/server`, unit tests are opt-in—the user decides when to add them. Skip permanent unit tests by default; only add one when asked or clearly warranted (security/auth boundary, durable state, or public contract).
- Verify changes by running the code or throwaway scripts, not by committing tests. Prefer `bun -e` (no file written); if you write a script, delete it when done and never commit it.
- When a change breaks an existing test, don't blindly rewrite it to pass: fix clear regressions, raise seemingly unintentional behavioral changes to the user, update the test only when the contract intentionally changed, or ask to delete it if obsolete.
- Prefer `@anomaly/tear` over large unit tests for stateful concurrency, restart, or lifecycle models.
- When writing or editing tests: confirm a new test fails before the fix, avoid mocks (`globalThis.*` only as a last resort), and test the actual implementation without duplicating logic.
- Tests cannot run from repo root (guard: `do-not-run-tests-from-root`); run from package directories such as `packages/core`.
- Before writing or changing tests, read the matching skill in `.opencode/skills`: `unit-tests` (bun test) or `tui-tests` (OpenTUI renderer tests). They cover what has made tests slow or flaky in CI.
- Two host conditions make local runs differ from CI on Linux. The GitLab OAuth tests (`packages/core/test/plugin/provider-gitlab-oauth.test.ts`) bind `127.0.0.1:8080`, the callback port registered with the bundled GitLab application, and fail with `EADDRINUSE` when another service owns it. A checkout under a directory with its own `node_modules` (such as `~/node_modules`) resolves undeclared dependencies from it, which hides a missing dependency that CI would catch. Run the tests in an unprivileged user, mount and network namespace with loopback up and the ancestor `node_modules` hidden. This needs no root, container or bind mount:

  ```bash
  unshare --user --map-root-user --mount --net sh -c 'ip link set lo up && mount -t tmpfs tmpfs "$HOME/node_modules" && cd packages/core && bun run script/test.ts test/plugin/provider-gitlab-oauth.test.ts'
  ```

  Run it from the repository root; it needs `ip` (iproute2) and an existing `~/node_modules` mount point. Drop the `mount` step when there is no ancestor `node_modules`. The namespace has no network beyond loopback, so tests that download (npm, Git remotes) need a normal run. Inside it `getuid()` is 0, so permission-gated tests skip and root-only code paths run: use it to isolate the port or `node_modules` for specific files, not to validate the whole suite.

## Checks

- While iterating on a change, don't run compile checks (`cargo check`, `clippy`, `bun typecheck`) or guardrail scripts. The build or run that produces what you're looking at is the only compile needed. Run checks and guardrails once, when preparing a PR.
- Run `bun run check` from the repository root for lint, type-checking, and the Protocol OpenAPI freshness check.
- Run `bun run hygiene:gitleaks` on a clean checkout or `git archive` export to match CI's pinned gitleaks scan.
- When changing `packages/ui`, also run `bun run lint:changed`. Fork CI does not run it; the pre-push hook checks committed changes against `origin/integration-v2`.
- During focused iteration, run `bun typecheck` from the affected package directory (for example, `packages/core`). Never run `tsc` directly.
- Validate whitespace with plain `git diff --check`, or check formatting with Prettier (`bun run prettier --ignore-unknown --check .`). `jj diff` has no `--check` flag.
- Local `typecheck` scripts use `bun check`. CI and package publishing run `typecheck:tsc`, which uses the official TypeScript compiler (`@typescript/native`). When the two disagree, `tsc` is the source of truth; reproduce with `bun run typecheck:tsc` from the package directory.
- `bun check` aims to match TypeScript 7.1, not the `7.0.2` that `process.versions.typescript` reports (oven-sh/bun#46536). When `bun check` and `tsc` from the pinned `@typescript/native` report different errors, file a minimal, dependency-free repro at https://github.com/oven-sh/bun/issues, with the output of both. `bun check` writes no declaration files, so declaration-emit errors such as TS5088 or TS2883 are expected to appear only in `tsc`; do not report those.

## Remote port probes

- Check whether a remote port accepts connections with a timeout-bounded connect. In bash, use `/dev/tcp` under `timeout`. Otherwise use `nc -z` with a connect timeout.
- Do not use `lsof` for that probe. On macOS a read-only listener precheck can enter uninterruptible sleep and ignore `SIGTERM` and `SIGKILL`.

## Dependencies

- This workspace uses Bun's isolated linker (`configVersion` 1 in `bun.lock`; `bunfig.toml` does not set `install.linker`). `node_modules` links a package only for the workspace that declares it.
- Trace an installed package, including a transitive one, with `bun pm why <pkg>` from the repository. `bun pm ls` lists the workspace; `bun pm ls --all` lists the lockfile.
- Resolve direct dependencies from the workspace that declares them. For transitive dependencies, use `createRequire` to follow each declaring dependency. `packages/desktop` and `packages/gui-extensions` declare `lighthouse`, whose chain is `lighthouse` → `configstore` → `xdg-basedir`; neither workspace declares `configstore` or `xdg-basedir`, so resolving either directly there fails. Run this example from `packages/desktop`:

  ```bash
  bun -e '
  import { createRequire } from "node:module"
  const lighthouse = require.resolve("lighthouse")
  const configstore = createRequire(lighthouse).resolve("configstore")
  console.log(createRequire(configstore).resolve("xdg-basedir"))
  '
  ```

## Plugin Loading

- Plugins load asynchronously. Server handlers never wait for them (`Plugin.awaitActivation`), never retry until something appears, and never turn slow plugins into a timeout or 503. This applies to reads and to actions such as `generate.*`, `rpc.call`, `vcs.init` and `websearch.query`.
- The server answers with what is loaded now: lists may be empty or partial on a cold Location, and an action whose model, provider or RPC hasn't loaded yet fails with not-found. That is expected, not a bug to fix on the server.
- Clients are responsible for making sure what they need is loaded before they call. Long-lived clients refresh on the matching `*.updated` event (`model.updated`, `agent.updated`, `skill.updated`, `integration.updated`, `plugin.updated`, ...). One-shot clients (CLI commands, ACP, SDK callers) wait on their side, for example by polling `plugin.list` or the entry they need. See `packages/cli/src/services/plugin-startup.ts`.
- Running the hooks that are registered and waiting for their result is fine (for example `hooks.trigger("session", "http.request", ...)`). What is not allowed is waiting for plugins to load first: if the plugin that adds a hook hasn't loaded yet, the call runs without that hook.

## V2 Session Core

- Keep durable events minimal: record irreducible new facts and do not repeat state derivable by folding the ordered aggregate history. Enrich projections and read models with previous or derived state when consumers need self-contained views.
- Keep durable prompt admission separate from model execution. `Session.prompt(...)` publishes `session.inbox.enqueued`, whose projection inserts one durable `session_inbox` row. Unless `resume: false` requests admit-only behavior, the same transaction rings the Session doorbell and the final fence check schedules `SessionExecution.poke(sessionID)`. Delivery publishes `session.inbox.delivered`; its projection consumes the inbox row and inserts the visible message in the same transaction. `session_inbox` stores only unconsumed work.
- Reusing a Session ID adopts the existing Session. Reusing a user or synthetic inbox item ID is idempotent when Session and type match: the first admission wins and the retried payload, metadata, and delivery mode are ignored, whether the item is still pending or already delivered (reconciled from the projected message without retained enqueue history). Cross-Session or cross-type reuse fails. Control items keep their operation-specific conflict behavior.
- Keep `SessionExecution` process-global and Session-ID based. Its local implementation owns the process-local Session coordinator and discovers placement through `SessionStore` plus `LocationServiceMap.get(session.location)` only when a drain starts; no layer should take a Session ID. V2 interruption targets the active process-local ownership chain for that Session; a user stop silences the durable doorbell even when idle, while inactivity preserves pending work. The public API rejects an unknown Session.
- Keep `SessionRunner`, model resolution, tool registry, permissions, and filesystem Location-scoped. Omitted `Location.workspaceID` means implicit-local placement; explicit workspace identity remains reserved for future placement semantics.
- Preserve one explicit `llm.stream(request)` call per Physical Attempt and reload projected history before durable continuation. A logical Step may use generic pre-output retries, one full-context retry after continuation rejection, incomplete-stream continuation, or one overflow-compaction rebuild. Generic retries retain the logical step number and do not consume another agent-step allowance. Do not delegate orchestration to an in-memory tool loop.
- Keep local Session drains process-local until clustering is implemented. `SessionRunCoordinator` joins explicit same-Session resumes, coalesces prompt wakeups, and allows different Sessions to run concurrently. A write-ahead execution claim marks a process-local busy period for restart recovery: terminal completion, failure, or user interruption releases it, while shutdown interruption and process death preserve it. Startup recovery resumes claimed Sessions with durable per-execution attempt accounting. Running subagent Jobs own recovery of the children they represent. The claim is a recovery marker, not clustered ownership, fencing, or an exactly-once guarantee.
- Keep provider-specific native compaction mechanisms in `@opencode/ai` behind `LLMClient.compact`. `SessionCompaction` chooses a summary or native compaction from the model's `compaction` setting and owns route provenance, request shrinking, the retry policy, interruption, usage accounting, and checkpoint persistence.
- Keep delivery vocabulary explicit. Prompts steer by default. At safe step boundaries, steered compaction takes priority up to the first steered move control; other steers retain enqueue order. At an idle boundary, steers take priority; otherwise exactly one queued item delivers before the runner reevaluates continuation. Inbox items may be cancelled or changed between queue and steer before delivery. Promoting new user input resets the selected agent's step allowance; a batch of steers resets it once.
- One step is one logical LLM call; its durable record covers only the model-visible span. Do not write "provider turn", and do not use bare "turn" for a single call: "turn" is reserved for the future assistant-turn unit containing all steps from prompt promotion until the session would go idle.
- Keep event replay ownership separate from clustered Session execution ownership.
- Keep the Instructions algebra and built-ins in `src/instructions`; keep instruction producers with their observed domains, and keep Session History selection plus `InstructionState` and `InstructionEntry` persistence Session-owned. `InstructionDiscovery` observes ambient global and upward-project instructions. The runner composes built-ins, discovery, guidance, and entries explicitly in `loadInstructions`; there is no instruction registry.
- `session.instructions.updated` stores changed source keys and content hashes and may freeze rendered chronological update text. Blob values live once in `instruction_blob`; the projected `instruction_state` row is the normal boundary-processing source of current and initial values. Request assembly renders the epoch baseline from stored values, while later frozen updates enter history as durable System messages. Completed compaction moves the instruction epoch; Session movement retains it so destination instruction changes are chronological. Committed reverts retain the baseline and fold surviving updates when the boundary can be reconstructed, clearing the state otherwise. Forks adopt the parent's state at the copied boundary when available and fall back to its newest instruction values. Unavailable sources retain the last value and block only the initial complete delta.

## Plugin state

Registries such as skills, commands, agents, tools, MCP, formatters, and the model catalog are `State`s (`packages/core/src/state.ts`). Tool registration detail is in `packages/core/src/tool/AGENTS.md`.

- Register a synchronous transform. Do not mutate a live registry. A rebuild starts from `initial()` and runs every registered transform once, in order. A transform that throws inside a plugin group drops that plugin's registrations.
- Refresh captured inputs, then `reload()`. Do not register another transform on each refresh. The plugin supervisor handles file create, edit, and delete: an edit drops the old generation and runs the new one. Config, MCP, and plugins reload the same way. Do not tell the user to quit or run `/reload` for those changes. `/reload` is `location.reload`, a separate command.
- A step keeps the snapshot it already captured. A tool written mid-step is visible on the next step of the same turn, not inside the request that is already running. Callers may retain a `get()` result; later reloads do not rewrite it.
