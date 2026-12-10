import { intro, log, outro, spinner } from "@clack/prompts"
import { Effect, Option } from "effect"
import { Commands } from "../commands"
import { Runtime } from "../../framework/runtime"
import { Updater } from "../../services/updater"
import { handlePromptErrors } from "../../ui/prompt"
import { OPENCODE_VERSION } from "../../version"
import { stripVTControlCharacters } from "node:util"

export default Runtime.handler(
  Commands.commands.upgrade,
  Effect.fn("cli.upgrade")(
    function* (input) {
      intro("Upgrade")
      const updater = yield* Updater.Service
      const method = Option.getOrUndefined(input.method) ?? (yield* updater.method())
      if (!method)
        return yield* Effect.fail(
          (yield* updater.managed(Option.getOrUndefined(input.target))) ??
            new Updater.UpgradeError({
              title: "Could not detect the installation method",
              detail: `${process.execPath} is not listed as a global npm, pnpm, Bun, or Yarn package.`,
              command: `npm install --global ${Updater.packageName}`,
              retry:
                "If this is a standalone binary, run that command and use the new copy instead; --method alone leaves this binary in place. If a package manager installed it, pass --method with its name.",
            }),
        )

      log.info(`Using method: ${method}`)
      const target = Option.getOrUndefined(input.target) ?? (yield* updater.latest())
      const version = target.trim().replace(/^v/, "")
      if (version === OPENCODE_VERSION) {
        log.warn(`Shuvcode upgrade skipped: ${version} is already installed`)
        // Rerunning the upgrade is how a Desktop refresh that failed gets retried.
        if (!input.skipDesktop) yield* refreshDesktop(updater, version)
        outro("Done")
        return
      }

      log.info(`From ${OPENCODE_VERSION} → ${version}`)
      const progress = spinner()
      progress.start("Upgrading...")
      yield* updater.upgrade(method, target).pipe(
        Effect.tap(() => Effect.sync(() => progress.stop("Upgrade complete"))),
        Effect.tapCause(() => Effect.sync(() => progress.stop("Upgrade failed", 1))),
      )
      if (!input.skipDesktop) yield* refreshDesktop(updater, version)
      outro("Done")
    },
    (effect) =>
      handlePromptErrors(
        effect.pipe(
          Effect.mapError((error) =>
            error instanceof Updater.UpgradeError ? new Error(formatUpgradeError(error), { cause: error }) : error,
          ),
        ),
      ),
  ),
)

// Desktop is refreshed after the CLI and never fails the upgrade: every outcome is reported and the command goes on.
const refreshDesktop = Effect.fnUntraced(function* (updater: Updater.Interface, version: string) {
  const progress = spinner()
  const downloading = { started: false }
  const result = yield* updater.desktop(version, (name) => {
    downloading.started = true
    progress.start(`Downloading ${name}...`)
  })
  if (!result || result.type === "absent") return
  if (result.type === "updated") {
    progress.stop(`Shuvcode Desktop updated to ${version}: ${result.path}`)
    log.info("Restart Shuvcode Desktop to use the new version.")
    return
  }
  if (downloading.started) progress.stop("Shuvcode Desktop was not updated", 1)
  if (result.type === "current") return log.info(`Shuvcode Desktop is already ${version}: ${result.path}`)
  if (result.type === "skipped") return log.warn(`Shuvcode Desktop was not updated. ${result.message}`)
  log.warn(
    `Shuvcode Desktop was not updated. ${result.message}\nThe CLI upgrade is unaffected; run shuvcode upgrade again to retry.`,
  )
})

function formatUpgradeError(error: Updater.UpgradeError) {
  const clean = (value: string) => stripVTControlCharacters(value).replaceAll("\r", "").trim()
  const line = (value: string) => clean(value).replace(/\s+/g, " ")
  const detail = wrap(clean(error.detail), Math.max(24, (process.stdout.columns ?? 80) - 7)).join("\n")
  return [
    line(error.title),
    "",
    detail,
    ...(error.command ? ["", field("Command", line(error.command))] : []),
    field("Retry", line(error.retry)),
  ].join("\n")
}

function field(label: string, value: string) {
  const prefix = label.padEnd(9)
  const width = Math.max(24, Math.min(61, (process.stdout.columns ?? 80) - prefix.length - 10))
  const lines = wrap(value, width)
  return lines.map((line, index) => `${index === 0 ? prefix : " ".repeat(prefix.length)}${line}`).join("\n")
}

function wrap(value: string, width: number) {
  return value.split("\n").flatMap((source) => {
    if (source.length <= width) return [source]
    return source.split(/\s+/).reduce<string[]>((result, word) => {
      const index = result.length - 1
      if (index < 0 || result[index].length + word.length + 1 > width) result.push(word)
      else result[index] += ` ${word}`
      return result
    }, [])
  })
}
