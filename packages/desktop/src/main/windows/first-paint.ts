import { resolveThemeVariant } from "@opencode/ui/theme/resolve"
import type { DesktopTheme } from "@opencode/ui/theme/types"
import type { Json } from "effect/Schema"
import s2ThemeJson from "../../../../ui/src/theme/themes/s2-dark.json"

// SAFETY: the bundled S2Code Dark JSON is loaded as a DesktopTheme by the UI package too.
const s2Theme = s2ThemeJson as DesktopTheme

export function nativeThemeSource(stored: Json | undefined) {
  return stored === "light" || stored === "system" ? stored : "dark"
}

export function firstPaintBackground(mode: "light" | "dark") {
  return resolveThemeVariant(s2Theme[mode], mode === "dark")["background-base"]
}

export function captionSymbolColor(mode: "light" | "dark", contrastColor?: string) {
  return contrastColor ?? s2ThemeJson[mode].overrides["icon-base"].slice(0, 7)
}
