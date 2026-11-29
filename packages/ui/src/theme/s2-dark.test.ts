import { describe, expect, test } from "bun:test"
import { contrastRatio, hexToOklch } from "./color"
import { resolveThemeVariant } from "./resolve"
import type { DesktopTheme, HexColor } from "./types"
import { resolveThemeVariantV2 } from "./v2/resolve"

const theme: DesktopTheme = await Bun.file(new URL("./themes/s2-dark.json", import.meta.url)).json()

function tokens(mode: "light" | "dark") {
  const dark = mode === "dark"
  const all: Record<string, string> = {
    ...resolveThemeVariantV2(theme[mode], dark),
    ...resolveThemeVariant(theme[mode], dark),
  }
  const resolve = (value: string | undefined, depth = 0): string | undefined =>
    value?.startsWith("var(--") && depth < 10 ? resolve(all[value.slice(6, -1)], depth + 1) : value
  return Object.fromEntries(Object.keys(all).map((key) => [key, resolve(all[key])]))
}

function hex(value: string | undefined) {
  // SAFETY: the pattern verifies a six- or eight-digit hex color; alpha is dropped for hue checks.
  return value && /^#[\da-f]{6}(?:[\da-f]{2})?$/i.test(value) ? (value.slice(0, 7) as HexColor) : undefined
}

describe("s2-dark", () => {
  test.each(["light", "dark"] as const)("%s resolves no purple or indigo colors", (mode) => {
    const tinted = Object.entries(tokens(mode)).flatMap(([key, value]) => {
      const color = hex(value)
      if (!color) return []
      const oklch = hexToOklch(color)
      return oklch.c >= 0.04 && oklch.h >= 268 && oklch.h <= 345 ? [`${key}=${value} (${oklch.h.toFixed(0)})`] : []
    })
    expect(tinted).toEqual([])
  })

  test("dark keeps the S2Code canvas, surfaces and steel-blue accent", () => {
    const resolved = tokens("dark")
    expect(resolved["v2-background-bg-base"]).toBe("#0c1119ff")
    expect(resolved["v2-background-bg-deep"]).toBe("#121923ff")
    expect(resolved["v2-background-bg-layer-01"]).toBe("#161d28ff")
    expect(resolved["v2-text-text-accent"]).toBe("#60a5faff")
    expect(resolved["v2-background-bg-accent"]).toBe("#2f6fb8ff")
    expect(resolved["v2-state-fg-warning"]).toBe("#f59e0bff")
    expect(
      contrastRatio(hex(resolved["v2-text-text-base"])!, hex(resolved["v2-background-bg-base"])!),
    ).toBeGreaterThanOrEqual(12)
  })
})
