import { expect, test } from "bun:test"
import { RGBA } from "@opentui/core"
import { resolveThemeDocument, rgbToOklch, themeModes } from "@opencode/theme/tui"
import { allThemes, DEFAULT_THEME_NAME, getDefaultTheme, getS2DarkTheme } from "../../src/theme"
import { contrastRatio } from "../../src/theme/color"

const modes = ["dark", "light"] as const

function colors(value: unknown, path: string): [string, RGBA][] {
  if (value instanceof RGBA) return [[path, value]]
  if (typeof value !== "object" || value === null) return []
  return Object.entries(value).flatMap(([key, item]) => colors(item, `${path}.${key}`))
}

test("s2-dark is the registered default theme", () => {
  expect(DEFAULT_THEME_NAME).toBe("s2-dark")
  expect(allThemes()["s2-dark"]).toBe(getS2DarkTheme())
  expect(getDefaultTheme()).toBe(getS2DarkTheme())
  expect(allThemes().nightowl).toBeDefined()
  expect(allThemes().opencode).toBeDefined()
  expect(themeModes(getDefaultTheme())).toEqual(["light", "dark"])
})

test.each(modes)("s2-dark %s text, feedback, actions and diffs meet WCAG AA", (mode) => {
  const theme = resolveThemeDocument(getDefaultTheme(), mode)
  const background = theme.background.base
  const pairs: [string, RGBA, RGBA][] = [
    ["text", theme.text.base, background],
    ["muted", theme.text.muted, background],
    ["faint", theme.text.faint, background],
    ["text on raised", theme.text.base, theme.background.raised.base],
    ["muted on raised", theme.text.muted, theme.background.raised.base],
    ["error", theme.text.feedback.error.base, background],
    ["warning", theme.text.feedback.warning.base, background],
    ["success", theme.text.feedback.success.base, background],
    ["info", theme.text.feedback.info.base, background],
    ["focused action", theme.text.action.primary.focused, theme.background.action.primary.focused],
    ["selected action", theme.text.action.primary.selected, background],
    ["destructive", theme.text.action.destructive.base, theme.background.action.destructive.base],
    ["formfield focused", theme.text.formfield.focused, background],
    ["formfield selected", theme.text.formfield.selected, background],
    ["selection", theme.text.selection, theme.background.selection],
    ["markdown strong", theme.markdown.strong, background],
    ["markdown heading", theme.markdown.heading, background],
    ["markdown link", theme.markdown.link, background],
    ["diff added", theme.diff.text.added, theme.diff.background.added],
    ["diff removed", theme.diff.text.removed, theme.diff.background.removed],
    ["diff context", theme.diff.text.context, theme.diff.background.context],
    ["diff added gutter", theme.diff.lineNumber.text, theme.diff.lineNumber.background.added],
    ["diff removed gutter", theme.diff.lineNumber.text, theme.diff.lineNumber.background.removed],
    ["diff added sign", theme.diff.highlight.added, theme.diff.lineNumber.background.added],
    ["diff removed sign", theme.diff.highlight.removed, theme.diff.lineNumber.background.removed],
  ]
  const failures = pairs.flatMap(([name, foreground, back]) => {
    const ratio = contrastRatio(foreground, back)
    return ratio >= 4.5 ? [] : [`${name}: ${ratio.toFixed(2)}`]
  })
  expect(failures).toEqual([])
})

test.each(modes)("s2-dark %s has no purple or indigo colors", (mode) => {
  const theme = resolveThemeDocument(getDefaultTheme(), mode)
  const tinted = colors(theme, "theme").flatMap(([path, color]) => {
    const value = rgbToOklch(color.r, color.g, color.b)
    return value.c >= 0.04 && value.h >= 268 && value.h <= 345 ? [`${path}: ${value.h.toFixed(1)}`] : []
  })
  expect(tinted).toEqual([])
})

test.each(modes)("s2-dark %s keeps amber for warnings and steel blue for the first agent", (mode) => {
  const theme = resolveThemeDocument(getDefaultTheme(), mode)
  const agent = rgbToOklch(theme.categorical[0][400].r, theme.categorical[0][400].g, theme.categorical[0][400].b)
  expect(agent.h).toBeGreaterThan(240)
  expect(agent.h).toBeLessThan(268)
  expect(theme.markdown.strong.equals(theme.text.feedback.warning.base)).toBeFalse()
  expect(theme.scrollbar.base.equals(theme.text.feedback.warning.base)).toBeFalse()
  expect(theme.text.formfield.selected.equals(theme.text.feedback.warning.base)).toBeFalse()
  expect(theme.categorical.some((scale) => scale[400].equals(theme.text.feedback.warning.base))).toBeFalse()
})

test("s2-dark raised surfaces stay on the neutral scale so the composer can step between them", () => {
  const theme = resolveThemeDocument(getDefaultTheme(), "dark")
  expect(theme.background.base.toInts()).toEqual(RGBA.fromHex("#0c1119").toInts())
  expect(theme.background.raised.base.toInts()).toEqual(RGBA.fromHex("#161d28").toInts())
  expect(theme.decrease(theme.background.raised.base).toInts()).toEqual(RGBA.fromHex("#1b232f").toInts())
})
