import path from "node:path"
export { DESKTOP_LINK_SCHEME } from "@opencode/app/desktop-link"

export type Channel = "local" | "dev" | "beta" | "prod"

export const PRODUCT_NAME = "Shuvcode"
export const CLI_NAME = "shuvcode"
export const CLI_RESOURCE = `${CLI_NAME}-cli`
export const CLI_VERSION_RESOURCE = `${CLI_RESOURCE}.version`
export const DESKTOP_ARTIFACT = `${CLI_NAME}-desktop`
export const PROJECT_URL = "https://github.com/shuv1337/shuvcode"
const APP_ID_BASE = "dev.shuv.shuvcode.desktop"

const appNames: Record<Channel, string> = {
  local: `${PRODUCT_NAME} Dev`,
  dev: `${PRODUCT_NAME} Dev`,
  beta: `${PRODUCT_NAME} Beta`,
  prod: PRODUCT_NAME,
}

const appIDs: Record<Channel, string> = {
  local: `${APP_ID_BASE}.dev`,
  dev: `${APP_ID_BASE}.dev`,
  beta: `${APP_ID_BASE}.beta`,
  prod: APP_ID_BASE,
}

// Unpackaged dev runs keep the dev profile directory (`appID`), but use a separate Windows
// AppUserModelID: Electron writes a Start Menu `Electron.lnk` with the active AUMID on the first
// toast, which would otherwise shadow the installed Shuvcode Dev shortcut and route its toast
// clicks to bare `electron.exe`.
const LOCAL_APP_USER_MODEL_ID = `${APP_ID_BASE}.local`

export function resolveIdentity(channel: Channel, packaged: boolean) {
  return {
    appName: appNames[packaged ? channel : "dev"],
    appID: appIDs[packaged ? channel : "dev"],
    appUserModelID: packaged ? appIDs[channel] : LOCAL_APP_USER_MODEL_ID,
  }
}

export function cliResource(platform: string, suffix = "") {
  return `${CLI_RESOURCE}${suffix}${platform === "win32" ? ".exe" : ""}`
}

export function cliVersionPath(executable: string) {
  return `${executable.replace(/\.exe$/, "")}.version`
}

export function isCollidingDevShortcut(
  shortcut: { readonly appUserModelId?: string; readonly target: string },
  appUserModelID: string,
  execPath: string,
) {
  if (!shortcut.appUserModelId) return false

  if (shortcut.appUserModelId.toLowerCase() !== appUserModelID.toLowerCase()) return false

  return path.win32.normalize(shortcut.target).toLowerCase() !== path.win32.normalize(execPath).toLowerCase()
}
