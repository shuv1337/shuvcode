// Executable fork-boundary check for shuv1337/shuvcode.
// Fails if canonical Shuvcode identity drifts, retired upstream branding reappears in
// canonical surfaces, deliberate fork deltas are undone by an upstream merge, or preserved
// compatibility/provenance boundaries break.
//
// Runs on Bun or Node >= 18. Wired into scripts/guardrails/run.mjs.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(fileURLToPath(new URL("../..", import.meta.url)));
const args = process.argv.slice(2);
if (args.length !== 0 && !(args.length === 2 && args[0] === "--tree" && /^[0-9a-f]{40}$/.test(args[1]))) {
  console.error("Usage: fork-boundary.mjs [--tree <tree-sha>]");
  process.exit(2);
}

// Triage can check a git merge-tree result without checking it out.
const tree = args[1] && `${args[1]}:packages/desktop`;
function git(...args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8" });
}
const treePaths = tree && new Set(git("ls-tree", "--full-tree", "-rz", "--name-only", tree).split("\0"));
const errors = [];

function exists(relPath) {
  return treePaths ? treePaths.has(relPath) : existsSync(join(root, relPath));
}

function read(relPath) {
  if (!exists(relPath)) {
    errors.push(`missing required file: ${relPath}`);
    return null;
  }
  return tree ? git("show", `${tree}/${relPath}`) : readFileSync(join(root, relPath), "utf8");
}

function mustContain(relPath, needle, reason) {
  const text = read(relPath);
  if (text === null) return;
  if (!text.includes(needle)) {
    errors.push(`${relPath}: missing ${JSON.stringify(needle)} (${reason})`);
  }
}

function mustNotContain(relPath, needle, reason) {
  const text = read(relPath);
  if (text === null) return;
  if (text.includes(needle)) {
    errors.push(`${relPath}: contains retired ${JSON.stringify(needle)} (${reason})`);
  }
}

// Canonical surfaces. Cargo crate and wire protocol names are compatibility surfaces.
mustContain("docs/fork-contract.md", "shuv1337/shuvcode`", "monorepo fork contract");
mustContain("docs/fork-contract.md", "9898e5b273", "Rune baseline");
mustContain("LICENSE", "MIT License", "MIT license preserved");
if (!exists("THIRD_PARTY_NOTICES.md")) errors.push("missing THIRD_PARTY_NOTICES.md");
mustContain("README.md", "# Shuvcode Desktop", "canonical README title");
mustContain("README.md", "anomalyco/opencode-rune", "upstream attribution");
mustNotContain("README.md", "anoma.ly/release/opencode/desktop-rune", "upstream releases");
const product = "crates/win-install/src/product.rs";
for (const marker of [
  'EXE: &str = "shuvcode-rune.exe"', 'DLL: &str = "shuvcode-rune.dll"',
  'PUBLISHER: &str = "Shuvcode"', 'HOMEPAGE: &str = "https://github.com/shuv1337/shuvcode"',
  'STABLE_ID: &str = "dev.shuv.shuvcode.desktop"', 'FAMILY: &str = "dev.shuv.shuvcode.desktop"',
  'Some("stable") => "Shuvcode"', 'Some("stable") => "shuvcode"', '.with_app_artifact("shuvcode", "desktop")',
]) mustContain(product, marker, "stable app and receipt identity");
mustNotContain("apps/desktop-thin/src/main.rs", "refresh_staged_library", "do not install a staged DLL");
mustContain("apps/desktop/scripts/build-app.sh", "OPENCODE_RUNE_EXECUTABLE:-shuvcode-rune", "macOS executable");
mustContain("features/updater/src/config.rs", "cfg.auto_install_on_ready = enabled &&", "no automatic install override");
mustNotContain(product, '=> "opencode"', "official scheme");
mustContain("crates/win-install/src/win/location.rs", "!has_receipt(root)", "refuse foreign roots");
mustContain("crates/win-install/src/win/mod.rs", "has_receipt(root) && installed_root(p)", "require ownership to uninstall");
mustNotContain("crates/win-install/src/win/mod.rs", "LEGACY_RUNE_ID", "never adopt official Rune");
// 3. Isolated profile directories + shared browser engine compatibility (dirs.rs & install.rs)
mustContain("apps/desktop/src/workspace/system/dirs.rs", 'APP_ID: &str = "shuvcode-rune"', "canonical data dir id");
mustContain("apps/desktop/src/workspace/system/dirs.rs", 'DEBUG_APP_ID: &str = "shuvcode-rune.debug"', "canonical debug data dir id");
mustContain("apps/desktop/src/workspace/system/dirs.rs", '"dev.shuv.shuvcode.desktop"', "canonical macOS updates cache bundle");
mustContain("apps/desktop/src/workspace/system/dirs.rs", '"co.anomaly.opencode"', "preserved shared browser engine dir");
mustContain("apps/desktop/src/workspace/system/dirs.rs", '"ai.opencode.desktop"', "preserved official desktop seed dirs");
mustNotContain("apps/desktop/src/workspace/system/dirs.rs", 'APP_ID: &str = "rune-opencode"', "retired upstream data dir id");
mustContain("apps/desktop/src/plugin_host/runtime/sources.rs", 'parent.join("shuvcode-rune").join("plugins")', "canonical base-profile plugin root");
mustNotContain("apps/desktop/src/plugin_host/runtime/sources.rs", "rune-opencode", "retired upstream plugin profile");
mustNotContain("apps/desktop/src/workspace/system/dirs.rs", '"anomaly.opencode-rune"', "retired upstream bundle id");
mustContain("apps/desktop/src/workspace/system/install.rs", 'strip_prefix("dev.shuv.shuvcode.desktop.")', "canonical uninstall folder lookup");
mustNotContain("apps/desktop/src/workspace/system/install.rs", 'strip_prefix("anomaly.opencode-rune.")', "retired upstream uninstall prefix");

// 4. Desktop boot identity (boot.rs, telemetry.rs, web.rs)
mustContain("apps/desktop/src/workspace/lifecycle/launch/boot.rs", 'shuvcode-rune {} ({})', "canonical --version output");
mustContain("apps/desktop/src/workspace/lifecycle/launch/boot.rs", 'rune::set_app_id(product().linux_id())', "canonical Linux app_id");
mustContain("apps/desktop/src/workspace/lifecycle/launch/boot.rs", 'Some("stable") => "Shuvcode"', "canonical wasm window title");
mustContain("crates/opencode-platform/src/telemetry.rs", 'otlp_lite::start("shuvcode-rune"', "canonical telemetry service name");
mustContain("crates/opencode-storage/src/web/idb.rs", 'const DB: &str = "shuvcode-rune-storage";', "canonical web IndexedDB name");
mustContain("apps/desktop/src/shell/perf/export.rs", 'app: "shuvcode-rune"', "canonical perf export app slug");
mustContain("crates/opencode-runtime/src/machines/deep_link.rs", "shuvcode://", "canonical deep-link scheme");
mustContain("features/diag/src/capture/io.rs", 'format!("shuvcode-rune/{ver}', "canonical .runecap build id");
mustNotContain("features/diag/src/capture/io.rs", 'format!("opencode-rune/{ver}', "retired upstream .runecap build id");

// 5. Web app identity + compatibility auth username
mustContain("apps/web/index.html", "<title>Shuvcode</title>", "canonical web title");
mustContain("apps/web/boot.js", '`opencode:${pw.trim()}`', "preserved HTTP Basic auth username");
mustContain("apps/web/boot.js", "opencode.global.dat:language", "preserved locale localStorage key");
mustContain("apps/web/pwa/manifest.webmanifest", '"name": "Shuvcode"', "canonical PWA name");
mustContain("apps/web/pwa/manifest.webmanifest", '"short_name": "Shuvcode"', "canonical PWA short_name");

// 6. Packaging scripts
mustContain("apps/desktop/scripts/package-linux.sh", 'expected="shuvcode-rune $version', "canonical Linux --version check");
mustContain("apps/desktop/scripts/package-linux.sh", 'stem="$out/Shuvcode-Rune-$version-linux-$arch"', "canonical Linux artifact stem");
mustNotContain("apps/desktop/scripts/package-linux.sh", "OpenCode-Rune-", "retired Linux artifact stem");
mustContain("apps/desktop/scripts/package-linux.sh", "app_name=Shuvcode wm_class=dev.shuv.shuvcode.desktop slug=shuvcode-rune", "canonical Linux .desktop name");
mustContain("apps/desktop/scripts/package-linux.sh", "Package: $slug", "canonical deb package name");
mustContain("apps/desktop/scripts/package-linux.sh", "OPENCODE_RUNE_BUNDLE_CLI:-0", "fork delta: do not bundle opencode-cli by default");
mustContain("apps/desktop/scripts/build-app.sh", 'stable) PRODUCT_NAME=Shuvcode', "canonical macOS app name");
mustContain("apps/desktop/scripts/build-app.sh", 'DEFAULT_BUNDLE_ID=dev.shuv.shuvcode.desktop DEFAULT_URL_SCHEME=shuvcode', "canonical macOS bundle id");
mustContain("apps/desktop/scripts/build-app.sh", "OPENCODE_RUNE_BUNDLE_CLI:-0", "fork delta: macOS does not bundle opencode-cli by default");
mustContain("apps/installer/scripts/package.ps1", '$stem = "Shuvcode-Rune-$version-windows-$Arch"', "canonical Windows artifact stem");
mustContain("apps/installer/scripts/package.ps1", "Set-Content -LiteralPath (Join-Path $stage 'shuvcode-cli.version') -Value \"$version`n\"", "Windows Desktop release marker");

// 7. Deliberate fork deltas (sidecar disabled, shuvcode discovery, port 4919, upstream updater disabled)
const sidecarPath = "apps/desktop/src/workspace/servers/sidecar/mod.rs";
const sidecar = read(sidecarPath);
if (sidecar !== null && !/pub fn managed\(\) -> bool \{\s*(?:\/\/[^\n]*\n\s*)*false\s*\}/.test(sidecar)) {
  errors.push(`${sidecarPath}: sidecar::managed() must unconditionally return false`);
}
if (sidecar !== null) {
  if (!/pub fn disable\(\) \{\s*(?:\/\/[^\n]*\n\s*)*if !managed\(\) \{\s*return;\s*\}/.test(sidecar)) {
    errors.push(`${sidecarPath}: disable() must return before touching an unmanaged service`);
  }
  if (!/pub fn shutdown_on_quit\(stop_service: bool\) \{\s*dispose\(\);\s*if !stop_service \|\| !managed\(\) \{\s*return;\s*\}/.test(sidecar)) {
    errors.push(`${sidecarPath}: shutdown_on_quit() must not stop an unmanaged service`);
  }
}
mustContain("plugins/pairing/app.js", "// shuv1337 fork: never change or start a local OpenCode service", "fork delta: Pairing never changes or starts a local OpenCode service");
mustNotContain("plugins/pairing/app.js", 'kind: "set-remote"', "fork delta: Pairing setRemote must not dispatch a service change");
mustContain("plugins/pairing/app.js", 'args: [...cli.args, "service", "get", "remote"]', "fork delta: Pairing runs only the read-only service command");
mustNotContain("plugins/pairing/app.js", 'program: "opencode"', "fork delta: Pairing must not fall back to the official desktop in PATH");
const localService = read("crates/opencode-kit/src/local_service.rs");
if (localService !== null) {
  const shuvPaths = [...localService.matchAll(/\.join\("shuvcode"\)/g)];
  const ocIdx = localService.indexOf('.join("opencode")');
  if (shuvPaths.length !== 2 || ocIdx === -1 || shuvPaths.some((path) => path.index > ocIdx)) {
    errors.push("crates/opencode-kit/src/local_service.rs: both shuvcode/service.json paths must precede opencode/service.json");
  }
  if (!localService.includes("let svc_port = local_port(&svc.base)?;")) {
    errors.push("crates/opencode-kit/src/local_service.rs: password port aliases must require a loopback service base");
  }
}
mustContain("crates/opencode-kit/src/client.rs", 'DEFAULT_SERVER: &str = "http://127.0.0.1:4919"', "fork delta: Shuvcode default port 0x1337");
mustContain("crates/opencode-ui/src/wordmark.rs", 'shuv1337 fork: "shuvcode" wordmark', "canonical shuvcode new-session wordmark");
mustContain("features/egg/src/draw.rs", 'shuv1337 fork: "shuvcode" logo blocks', "canonical shuvcode animated wordmark");
mustContain("features/egg/src/pins/mod.rs", 'shuv1337 fork: the "shuvcode" wordmark', "canonical shuvcode 3D pin board");
mustContain("features/settings/src/pages/about.rs", "['s', 'h', 'u', 'v', 'c', 'o', 'd', 'e']", "canonical shuvcode About wordmark");
mustContain("crates/opencode-ui/src/themes.rs", 'BASE: &str = "oc-2"', "OpenCode stays the base theme every other lays its tokens over");
mustContain("crates/opencode-ui/src/themes.rs", 'DEFAULT: &str = "s2-dark"', "fork delta: S2Code Dark is the default theme");
mustContain("crates/opencode-ui/src/themes.rs", 'include_str!("../../../apps/desktop/assets/shuvcode-themes.json")', "fork delta: bundled fork themes");
// Home's All hosts list and its hooks in upstream's Home.
mustContain("apps/desktop/src/shell/view/home.rs", "all_hosts::sessions_column(", "fork delta: All hosts sessions pane");
mustContain("apps/desktop/src/shell/view/home/servers.rs", "all_hosts::row_view(", "fork delta: All hosts row heads the grouped projects");
mustContain("apps/desktop/src/shell/view/home/servers.rs", "all_hosts::leave(", "fork delta: choosing a server leaves All hosts");
mustContain("apps/desktop/src/shell/view/home/projects.rs", "all_hosts::leave(", "fork delta: choosing a project leaves All hosts");
mustContain("apps/desktop/src/workspace/projects.rs", "all_hosts::register(", "fork delta: All hosts state and poll registered");
for (const path of ["apps/desktop/src/session/menu.rs", "apps/desktop/src/workspace/projects.rs"]) {
  const open = read(path)?.match(/fn open_session\([^)]*\)\s*\{([^}]*)\}/)?.[1] ?? "";
  const switched = open.indexOf("crate::servers::runtime::switch(self, server);");
  if (switched < 0 || open.indexOf("self.open(id, tx);") < switched) {
    errors.push(`${path}: open_session must switch to the session's host before opening it`);
  }
}
for (const path of ["apps/desktop/src/session/menu.rs", "apps/desktop/src/shell/view/home/all_hosts.rs"]) {
  if (!/runtime::with_server\((self|s), server, \|s\| s\.open_in_background\(id\)\)/.test(read(path))) {
    errors.push(`${path}: background opens must preserve the current host`);
  }
}
// GPT service tiers as speeds and the composer entry point at standard speed.
mustContain("crates/opencode-pickers/src/parse_stream.rs", "tier_speeds::infer(&models, &tiers, &mut speeds);", "fork delta: infer unmarked service tiers");
mustContain("crates/opencode-pickers/src/lib.rs", "mod tier_speeds;", "fork delta: service-tier inference module");
mustContain("crates/opencode-pickers/src/view.rs", 'trigger_wrap("speed-slot", button, shown)', "fork delta: reveal the Standard speed trigger in the composer");
mustContain("crates/opencode-pickers/src/parse_stream.rs", "tier_speeds::show_bases(", "fork delta: a shown speed keeps its base shown");
mustContain("crates/opencode-pickers/src/host.rs", 'Item::new(id.clone(), capitalize(&id))', "fork delta: speed menu labels match the trigger");
mustContain("apps/desktop/src/shell/view/composer/toolbar.rs", "[effort_w, speed_w]: [Option<f32>; 2]", "fork delta: the speed button is budgeted in the toolbar folds");
mustContain("apps/desktop/src/shell/view/composer/toolbar.rs", ".filter(|_| speed_shows)", "fork delta: Standard speed shows only where it fits");
mustContain("features/connect/src/list_intern/model.rs", 'v["body"]["service_tier"]', "fork delta: preserve tier evidence in compact catalogs");
mustContain("features/connect/src/picker_reads/wire/catalogs.rs", 'm.service_tier = sc.read_opt_string(bd)?', "fork delta: preserve tier evidence in streaming catalogs");
const forkThemes = read("apps/desktop/assets/shuvcode-themes.json");
if (forkThemes !== null) {
  try {
    const list = JSON.parse(forkThemes);
    const s2 = Array.isArray(list) ? list.find((t) => t && t.id === "s2-dark") : undefined;
    if (!s2 || s2.name !== "S2Code Dark" || typeof s2.dark !== "object" || typeof s2.light !== "object") {
      errors.push('apps/desktop/assets/shuvcode-themes.json: must carry { id: "s2-dark", name: "S2Code Dark", light, dark }');
    } else if (s2.dark["background-bg-base"] !== "#0c1119ff") {
      errors.push("apps/desktop/assets/shuvcode-themes.json: S2Code Dark canvas (background-bg-base) must stay #0c1119");
    }
  } catch (e) {
    errors.push(`apps/desktop/assets/shuvcode-themes.json: ${e.message}`);
  }
}
const updaterPlatform = read("features/updater/src/config_os.rs");
if (updaterPlatform !== null && !/fn fork_updater_enabled\(\) -> bool \{\s*(?:\/\/[^\n]*\n\s*)*false\s*\}/.test(updaterPlatform)) {
  errors.push("features/updater/src/config_os.rs: fork_updater_enabled() must return false so fork never auto-updates from anoma.ly");
}

mustContain("apps/web/index.html", "#0c1119", "dark first paint");
mustContain("apps/web/boot.js", "dark: '#0c1119'", "dark boot theme");
mustContain("apps/installer/scripts/package.ps1", "OPENCODE_RUNE_BUNDLE_CLI -eq '1'", "Windows CLI opt-in");
for (const marker of ["SQUIRREL_BRIDGE", "LEGACY_MACOS_TRAMPOLINE"]) {
  mustNotContain("apps/desktop/scripts/build-app.sh", marker, "no upstream handover");
}
for (const marker of ["Replaces:", "Obsoletes:", "compat_relaunch", "opencode-rune-browser-engine"]) {
  mustNotContain("apps/desktop/scripts/package-linux.sh", marker, "no upstream package collisions");
}
mustContain("scripts/install-local.sh", "StartupWMClass=dev.shuv.shuvcode.desktop", "local launcher");
mustContain("plugins/pairing/machine.js", "remoteDisabled: true", "read-only remote setting");
mustNotContain("plugins/pairing/init.js", '"set-remote"', "no remote mutation dispatch");
mustNotContain("plugins/pairing/controller.js", '"set-remote"', "no remote mutation dispatch");
const cli = "apps/desktop/src/workspace/servers/sidecar/cli.rs";
mustContain(cli, '"shuvcode.exe" } else { "shuvcode"', "fork CLI lookup");
mustNotContain(cli, "find_official", "no official CLI fallback");
for (const file of ["plugins/ssh/command.js", "plugins/wsl/runtime.js", "scripts/fetch-cli.mjs"]) {
  mustContain(file, "shuvcode", "fork CLI");
  mustNotContain(file, "@opencode/cli-", "official CLI package");
  mustNotContain(file, ["opencode.ai", "install"].join("/"), "official installer");
}
for (const file of ["mod.rs", "react.rs"]) {
  mustContain(`apps/desktop/src/session/events/${file}`, '"permission.cancelled"', "cancelled requests");
}
mustContain("apps/desktop/src/session/events/mod.rs", '&data["requestID"]', "permission request identity");
for (const id of ["claude-agent", "opencode.provider.claude-agent"]) {
  mustContain("crates/opencode-kit/src/integration.rs", `"${id}"`, "retired provider");
}
for (const file of [
  "crates/opencode-pickers/src/parse_stream.rs",
  "features/connect/src/catalog/decode.rs",
  "features/connect/src/list_intern/model.rs",
  "features/connect/src/view.rs",
  "features/settings/src/pages/models.rs",
  "features/settings/src/pages/providers/view.rs",
]) {
  mustContain(file, "hidden_provider", "filter retired providers");
}
function guarded(path, names, guard) {
  const text = read(path);
  for (const name of names) {
    const bodies = text?.split(`fn ${name}(`).slice(1) ?? [];
    if (!bodies.length || bodies.some(body => !body.slice(body.indexOf("{") + 1).trimStart().startsWith(guard))) {
      errors.push(`${path}: ${name} must start with ${guard}`);
    }
  }
}
guarded(sidecarPath, ["start", "restart_from_toast", "restart_bundled", "request", "ensure_service"], "if !managed()");
guarded("features/updater/src/config_os.rs", ["make_platform"], "if !fork_updater_enabled()");
guarded("features/updater/src/host.rs", ["start_decision", "attach_service", "supports_install_on_quit", "installs_on_quit", "handoff_quit", "arm_relaunch_on_quit"], "if !config_os::fork_updater_enabled()");
guarded("features/updater/src/requests.rs", ["check_with", "install_with"], "if !crate::config_os::fork_updater_enabled()");
guarded("features/updater/src/apply.rs", ["run_if_asked_with"], "if !crate::config_os::fork_updater_enabled()");

if (errors.length > 0) {
  for (const err of errors) console.error(`  FAIL   ${err}`);
  console.error(`fork-boundary: ${errors.length} error(s)`);
  process.exit(1);
}

console.log("fork-boundary: ok (canonical Shuvcode identity, compatibility boundaries, and fork deltas intact)");
