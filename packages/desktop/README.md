# Shuvcode Desktop

The Shuvcode Desktop app, built with Electron.

## Development

```bash
bun install
bun dev
```

## Build

`bun run build` prepares `resources/` (icons, metainfo and the bundled CLI) and builds the app into `out/`.
`bun run pack` then packages it, unsigned, into `dist/desktop/` at the repository root: a `.app` tarball on macOS,
the unpacked app on Windows, and AppImage/deb/rpm on Linux.

```bash
bun run build && bun run pack
```

Both read the same environment as every other release package:

| Variable                         | Meaning                                                                                                         |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `OPENCODE_CHANNEL`               | `dev` (default), `beta`, or `latest`/`prod`. Picks the app identity, icons and bundled CLI.                     |
| `OPENCODE_VERSION`               | Version stamped into the app and its packages.                                                                  |
| `OPENCODE_TARGET`                | `darwin-arm64`, `darwin-x64`, `windows-arm64`, `windows-x64`, `linux-x64`, `linux-arm64`. Defaults to the host. |
| `OPENCODE_DESKTOP_LINUX_TARGETS` | Comma-separated subset of `AppImage`, `deb`, `rpm` to package on Linux. Defaults to all three.                  |

The CLI is placed outside `app.asar` in the application's resources directory, and packaging fails if it is missing.
`bun run build` uses `packages/cli/dist` (or `OPENCODE_CLI_DIST`) when that holds the target's Shuvcode CLI.
Otherwise `dev` and `beta` download the latest published Shuvcode CLI from npm. `prod` and `latest` require a local CLI build.

The bundled CLI must be built for a shared service channel: `dev`, `beta`, `latest`, or `next`. Those register
`service.json`, the registration the desktop reads. Build one locally with
`OPENCODE_CHANNEL=dev bun run --cwd packages/cli build --single --baseline` (or `beta`, `latest`, `next`; use
`OPENCODE_CHANNEL=latest` for a production CLI build, not `prod`). A branch channel such as `integration-v2`, or an
unset `OPENCODE_CHANNEL` on a feature branch, registers `service-<channel>.json`, and `bun run build` rejects that CLI
instead of bundling it.

On Linux, `OPENCODE_DESKTOP_LINUX_TARGETS` selects which packages `bun run pack` builds: a comma-separated subset of
`AppImage`, `deb`, and `rpm`, defaulting to all three. On Arch Linux and Arch Linux ARM, electron-builder's bundled
`fpm` needs `libcrypt.so.1` for the `.deb` and `.rpm` targets; install it with `pacman -S libxcrypt-compat`, or build
only the AppImage with `OPENCODE_DESKTOP_LINUX_TARGETS=AppImage bun run pack`.

`bun dev` is separate from packaging: it uses local renderer/server mode, the dev app identity, and the CLI source by
default. `bun dev --download-server <version>` instead downloads that CLI version for local development.

## Desktop updates

Shuvcode desktop builds have separate production, beta and dev identities. The app does not update itself.

Each Shuvcode release on GitHub carries unsigned production builds, made by `.github/workflows/publish.yml` around
that release's CLI, each with a `.sha256` file beside it:

| Asset                                                | Platform                    |
| ---------------------------------------------------- | --------------------------- |
| `shuvcode-desktop-<version>-linux-x64.AppImage`      | Linux x64                   |
| `shuvcode-desktop-<version>-darwin-arm64.app.tar.gz` | macOS arm64, `Shuvcode.app` |

`shuvcode upgrade` refreshes an installed app from them after it upgrades the CLI, behind the `desktop_update` flag
(`OPENCODE_FLAGS=desktop_update`, or `experimental.desktop_update: true` in the global config). It finds the AppImage
that `~/.local/bin/shuvcode-desktop` links to, or the only `shuvcode-desktop*.AppImage` in `~/Applications`, and
`Shuvcode.app` in `/Applications` or `~/Applications`. The download is checked against its SHA-256 and then replaces
the app at the same path, so launchers and desktop entries keep working; restart the app to use it. Anything else
(another platform, several copies, a release without Desktop assets) is reported and skipped, and a Desktop problem
never fails the CLI upgrade. `--skip-desktop` leaves the app alone.

The macOS build is ad hoc signed, not notarized. A copy downloaded in a browser is quarantined and Gatekeeper refuses
it until `xattr -dr com.apple.quarantine Shuvcode.app`; the copy `shuvcode upgrade` installs is not quarantined.

## Startup benchmark

`perf/startup.bench.ts` times a launch with [strobe](https://github.com/anomalyco/strobe), from process spawn to what a
person waits for, in pairs of launches of two builds with an interval per case. Every launch runs in a private home
(its own `%APPDATA%`, XDG folders, database, config and service registration, the developer's `OPENCODE_*`, `OTEL_*`
and `SENTRY_*` environment removed), so it never touches the developer's app, profile or live service.

| Case                            | Launch                                                                              | Ends on      |
| ------------------------------- | ----------------------------------------------------------------------------------- | ------------ |
| launch to Home                  | Profile kept from earlier launches; the service already runs, from the bundled CLI. | Home         |
| launch to a restored tab        | Profile kept; the first launch's onboarding draft is restored.                      | The composer |
| launch to Home, service stopped | Profile kept; the desktop spawns its service.                                       | Home         |
| first launch                    | No profile or GPU shader caches: right after an install, onboarding opens a draft.  | The composer |
| dev start to Home               | `bun dev:desktop` with Vite's caches and `out` deleted.                             | Home         |

```bash
# A returning user's launches of two packaged builds (pack each with OPENCODE_CHANNEL=beta or prod), or two installed
# channels.
strobe bench perf/startup.bench.ts --target desktop --base exe:<old>/Shuvcode.exe --head exe:<new>/Shuvcode.exe
strobe bench perf/startup.bench.ts --target desktop --base app:shuvcode --head app:shuvcode-beta

# The first launch after an install.
strobe bench perf/startup.bench.ts --target install --base app:shuvcode --head app:shuvcode-beta

# The dev loop's cold start, dev against this checkout.
strobe bench perf/startup.bench.ts --target dev --base origin/dev --head .
```

strobe runs on Windows, macOS and Linux. Windows measures the most; on macOS a packaged launch needs a build whose bundle
id this account has never run (`packages/app/perf/README.md` lists what each OS gives).

Besides `launch.ready`, each launch reports its milestones as `launch.<name>` in ms since spawn: the main process's own
marks from its log (`entry`, `electron`, `window`, `served`, `bundle`, `logging`, `storage`, `init`, `layers`,
`visible`, `service.starting`, `service.ready`; `src/main/lifecycle/marks.ts`), or each step of the dev command's
output. `launch.painted` and `launch.settled` are when the window's pixels first and last changed, `cpu.work` is the CPU
every process used until ready, and `launch.node.*` is Node's bootstrap timing in builds that accept `--inspect`. The
first launch of each build is discarded, because a new binary pays the antivirus scan. The packaged
returning-user cases keep the GPU shader caches their build compiled in earlier launches, as a person's machine has
them; `first launch` starts each launch without them. `--why always` adds a profiled
launch per build: the main process and the renderer, both from their first statement.

A packaged beta or prod build registers itself as the `shuvcode://` handler when it starts, even from the bench; the
installed app takes the registration back on its next launch.
