import { execFile } from "node:child_process"

/**
 * Every shell opencode-pty runs inherits the daemon's macOS login session, and the daemon inherits the session of the
 * server that starts it. A server started over SSH runs in the Background session, where the login keychain is out of
 * reach and `codesign` fails with errSecInternalComponent. Such a server starts the daemon as a launchd job in the
 * user's GUI domain instead, or warns when the user has no GUI login.
 */
export type Launch =
  | { readonly type: "direct"; readonly warning?: string }
  | { readonly type: "gui"; readonly domain: string; readonly session: string }

export function choose(input: {
  readonly platform: NodeJS.Platform
  /** `launchctl managername`; undefined when it could not be read. */
  readonly session?: string
  readonly uid?: number
  /** Whether `gui/<uid>` exists, which it does while the user is logged in at the desktop. */
  readonly gui: boolean
}): Launch {
  if (input.platform !== "darwin" || input.session === undefined || input.session === "Aqua" || input.uid === undefined)
    return { type: "direct" }
  if (input.gui) return { type: "gui", domain: `gui/${input.uid}`, session: input.session }
  return {
    type: "direct",
    warning:
      `This server runs in the macOS ${input.session} session and user ${input.uid} has no desktop login, so ` +
      "terminal commands cannot use the login keychain (codesign fails with errSecInternalComponent). Log in at the " +
      "desktop, then restart the server.",
  }
}

export async function detect(): Promise<Launch> {
  if (process.platform !== "darwin") return { type: "direct" }
  const uid = process.getuid?.()
  const session = await launchctl(["managername"]).then(
    (output) => output.trim() || undefined,
    () => undefined,
  )
  // Only a server outside the GUI session needs to know whether one exists.
  const gui =
    session !== undefined &&
    session !== "Aqua" &&
    uid !== undefined &&
    (await launchctl(["print", `gui/${uid}`]).then(
      () => true,
      () => false,
    ))
  return choose({ platform: process.platform, session, uid, gui })
}

/** One label per daemon runtime name, so a restarted server can remove the job its predecessor started. */
export function label(name: string) {
  return `dev.shuvcode.opencode-pty.${name}`
}

/**
 * A job that runs once and is never restarted. It keeps the processes it leaves behind, as a detached child would,
 * and gets only the variables the daemon itself reads: each shell receives its whole environment in its request.
 */
export function plist(input: {
  readonly label: string
  readonly program: readonly string[]
  readonly environment: Readonly<Record<string, string>>
}) {
  const string = (value: string) => `<string>${escape(value)}</string>`
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    `<key>Label</key>${string(input.label)}`,
    `<key>ProgramArguments</key><array>${input.program.map(string).join("")}</array>`,
    `<key>EnvironmentVariables</key><dict>${Object.entries(input.environment)
      .map(([key, value]) => `<key>${escape(key)}</key>${string(value)}`)
      .join("")}</dict>`,
    "<key>RunAtLoad</key><true/>",
    "<key>KeepAlive</key><false/>",
    "<key>AbandonProcessGroup</key><true/>",
    "</dict>",
    "</plist>",
    "",
  ].join("\n")
}

export function launchctl(args: readonly string[]) {
  return new Promise<string>((resolve, reject) =>
    execFile("launchctl", args, { maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) return reject(new Error(`launchctl ${args.join(" ")} failed: ${stderr.trim() || error.message}`))
      resolve(stdout)
    }),
  )
}

function escape(value: string) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
}
