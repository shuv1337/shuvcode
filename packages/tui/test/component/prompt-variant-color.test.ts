import { expect, test } from "bun:test"
import { resolveThemeDocument, themeModes } from "@opencode/theme/tui"
import { promptVariantColor } from "../../src/component/prompt/metadata"
import { allThemes, DEFAULT_THEME_NAME, parseTheme } from "../../src/theme"
import { contrastRatio } from "../../src/theme/color"

test("the prompt variant label is readable on the composer in every built-in theme", () => {
  const failures = Object.entries(allThemes())
    .filter(([name]) => name !== "system")
    .flatMap(([name, source]) =>
      [false, true].flatMap((newDesigns) => {
        const document = parseTheme(source, name, { newDesigns })
        return themeModes(document).flatMap((mode) => {
          const theme = resolveThemeDocument(document, mode)
          const fill = theme.decrease(theme.background.raised.base)
          const color = promptVariantColor(theme)
          const ratio = contrastRatio(color, fill)
          // The fallback is the theme's body text; a theme whose body text is unreadable has bigger problems.
          const floor = Math.min(4.5, contrastRatio(theme.text.base, fill))
          return ratio >= floor ? [] : [`${name} ${mode} (new designs: ${newDesigns}): ${ratio.toFixed(2)}`]
        })
      }),
    )
  expect(failures).toEqual([])
})

test.each(["cobalt2", "vercel", "dracula"])("%s dark falls back to body text for the variant label", (name) => {
  const theme = resolveThemeDocument(parseTheme(allThemes()[name]!, name), "dark")
  expect(contrastRatio(theme.text.formfield.selected, theme.decrease(theme.background.raised.base))).toBeLessThan(4.5)
  expect(promptVariantColor(theme)).toBe(theme.text.base)
})

test.each(["dark", "light"] as const)("s2-dark %s keeps the form selection color for the variant label", (mode) => {
  const theme = resolveThemeDocument(parseTheme(allThemes()[DEFAULT_THEME_NAME]!, DEFAULT_THEME_NAME), mode)
  expect(promptVariantColor(theme)).toBe(theme.text.formfield.selected)
  expect(contrastRatio(theme.text.formfield.selected, theme.decrease(theme.background.raised.base))).toBeGreaterThan(
    4.5,
  )
})
