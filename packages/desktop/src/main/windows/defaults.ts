import { resolveThemeVariant } from "@opencode/ui/theme/resolve"
import type { DesktopTheme } from "@opencode/ui/theme/types"
import { desktopZoomLevels } from "@opencode/app/desktop-menu"
import { nativeTheme, systemPreferences, type BrowserWindowConstructorOptions } from "electron"
import { Predicate } from "effect"
import s2ThemeJson from "../../../../ui/src/theme/themes/s2-dark.json"
import { BACKGROUND_COLOR_KEY, COLOR_SCHEME_KEY, ZOOM_LEVEL_KEY } from "../storage/keys"
import { getStore } from "../storage/store"

// Frame defaults shared by the early window (created on ready, before the renderer exists) and the
// full window setup in appearance.ts, so both draw the same frame.

// SAFETY: s2-dark.json is the bundled Shuvcode theme, which the UI package loads as a DesktopTheme too.
const s2Theme = s2ThemeJson as DesktopTheme

// Match the renderer's 36px titlebar plus its former 8px content inset.
export const titlebarHeight = 44

export function restoreNativeTheme() {
  const stored = getStore().get(COLOR_SCHEME_KEY)
  nativeTheme.themeSource = stored === "light" || stored === "system" ? stored : "dark"
}

export function tone() {
  return nativeTheme.shouldUseDarkColors ? "dark" : "light"
}

// The colour the renderer reported on its last run, or the default theme's for the selected tone, so
// a window shown before the renderer paints already has the right background. Resolving a palette
// costs tens of milliseconds before the first window, so it only happens when nothing is stored.
export function storedBackgroundColor() {
  const saved = savedBackgroundColor()

  if (saved !== undefined) return saved
  const mode = tone()

  return resolveThemeVariant(s2Theme[mode], mode === "dark")["background-base"]
}

// The colour the renderer reported on its last run, if it ever did.
export function savedBackgroundColor() {
  const stored = getStore().get(BACKGROUND_COLOR_KEY)

  return Predicate.isString(stored) ? stored : undefined
}

// The zoom level chosen in settings or with Zoom In and Zoom Out, or 100% when none was saved.
export function storedZoomLevel() {
  const stored = getStore().get(ZOOM_LEVEL_KEY)

  return desktopZoomLevels.find((level) => level === stored) ?? 1
}

export function titlebarOverlay(mode: "light" | "dark" = tone(), zoom = 1) {
  return {
    color: "#00000000",
    symbolColor: captionSymbolColor(mode),
    height: Math.max(titlebarHeight, Math.round(titlebarHeight * zoom)),
  }
}

// A Windows contrast theme repaints the page in system colours (`forced-colors`), whatever theme the app picked, so the
// caption buttons draw in the theme's window text colour too.
function captionSymbolColor(mode: "light" | "dark") {
  if (process.platform === "win32" && nativeTheme.shouldUseHighContrastColors)
    return systemPreferences.getColor("window-text")

  return s2ThemeJson[mode].overrides["icon-base"].slice(0, 7)
}

// macOS and Windows hide the titlebar; Windows draws its window controls in an overlay sized to the zoom.
export function platformFrame(mode: "light" | "dark", zoom: number) {
  const frame: BrowserWindowConstructorOptions = {}

  if (process.platform === "darwin") {
    frame.titleBarStyle = "hidden"
    frame.trafficLightPosition = { x: 14, y: 14 }
  }

  if (process.platform === "win32") {
    frame.frame = false
    frame.titleBarStyle = "hidden"
    frame.titleBarOverlay = titlebarOverlay(mode, zoom)
  }

  return frame
}
