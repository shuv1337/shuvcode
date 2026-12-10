import { NodeServices } from "@effect/platform-node"
import { Effect } from "effect"
import { Command } from "effect/cli"
import { Commands } from "../../src/commands/commands"
import upgrade from "../../src/commands/handlers/upgrade"
import { Updater } from "../../src/services/updater"

const record = (event: unknown) => console.log(`EVENT ${JSON.stringify(event)}`)

await Effect.runPromise(
  Command.runWith(Commands.commands.upgrade.spec.pipe(Command.withHandler(upgrade)), { version: "test" })(
    process.argv.slice(2),
  ).pipe(
    Effect.provideService(Updater.Service, {
      run: () => Effect.die("Manual upgrades must not check for automatic updates"),
      check: () => Effect.die("Manual upgrades must not check for TUI updates"),
      apply: () => Effect.die("Manual upgrades must not apply TUI updates"),
      removal: () => undefined,
      managed: () => Effect.succeed(undefined),
      method: () =>
        Effect.sync(() => {
          record("method")
          return Updater.methods.find((method) => method === (process.env.UPGRADE_TEST_METHOD ?? "npm"))
        }),
      latest: () =>
        Effect.suspend(() => {
          record("latest")
          return process.env.UPGRADE_TEST_LATEST_ERROR
            ? Effect.fail(new Error("Update check failed"))
            : Effect.succeed("0.0.0-beta-new")
        }),
      upgrade: (method, version) =>
        Effect.suspend(() => {
          record({ method, version })
          return process.env.UPGRADE_TEST_INSTALL_ERROR ? Effect.fail(new Error("Permission denied")) : Effect.void
        }),
      // Unset, this is a build with the desktop_update flag off: the handler asks and gets nothing back.
      desktop: (version, onDownload) =>
        Effect.sync((): Updater.DesktopResult | undefined => {
          const outcome = process.env.UPGRADE_TEST_DESKTOP
          if (!outcome) return undefined
          record({ desktop: version })
          const path = "/home/test/Applications/shuvcode-desktop.AppImage"
          if (outcome === "current") return { type: "current", path }
          if (outcome === "skipped")
            return { type: "skipped", message: "The installed app is newer than this release." }
          onDownload?.("shuvcode-desktop-test.AppImage")
          if (outcome === "updated") return { type: "updated", path }
          return { type: "failed", message: "The download failed its SHA-256 check." }
        }),
    }),
    Effect.provide(NodeServices.layer),
  ),
)
