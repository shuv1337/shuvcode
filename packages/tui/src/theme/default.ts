import { parseThemeDocument, type ModeDefinition, type ThemeDocument } from "@opencode/theme/tui"
import s2Dark from "./assets/v2/s2-dark.json" with { type: "json" }

// Shuvcode's default theme. Upstream defaults to "opencode"; keeping the fork's choice here leaves the shared theme
// modules close to upstream.
export const DEFAULT_THEME_NAME = "s2-dark"

type BothModes = ThemeDocument & {
  readonly light: ModeDefinition
  readonly dark: ModeDefinition
}
let s2DarkTheme: BothModes | undefined

/** The "s2-dark" (S2Code Dark) theme. */
export function getS2DarkTheme() {
  s2DarkTheme ??= parseThemeDocument(s2Dark, "s2-dark") as BothModes
  return s2DarkTheme
}

/** The theme used when none is configured or the configured one cannot load. */
export function getDefaultTheme() {
  return getS2DarkTheme()
}
