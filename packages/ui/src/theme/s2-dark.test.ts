import { describe, expect, test } from "bun:test"
import { contrastRatio, hexToOklch } from "./color"
import { createThemeState, selectThemeId, transitionTheme, type ThemeEffect } from "./machine"
import { resolveThemeVariant } from "./resolve"
import type { DesktopTheme, HexColor } from "./types"
import { resolveThemeVariantV2 } from "./v2/resolve"

const theme: DesktopTheme = await Bun.file(new URL("./themes/s2-dark.json", import.meta.url)).json()
const oc2: DesktopTheme = await Bun.file(new URL("./themes/oc-2.json", import.meta.url)).json()
const bundled = new Set(["oc-2", "s2-dark", "nightowl"])

// The same merge as applyThemeCss: v2 tokens follow, and win over, the legacy ones.
function tokens(mode: "light" | "dark") {
  const dark = mode === "dark"
  const all: Record<string, string> = {
    ...resolveThemeVariant(theme[mode], dark),
    ...resolveThemeVariantV2(theme[mode], dark),
  }
  const resolve = (value: string | undefined, depth = 0): string | undefined =>
    value?.startsWith("var(--") && depth < 10 ? resolve(all[value.slice(6, -1)], depth + 1) : value
  return Object.fromEntries(Object.keys(all).map((key) => [key, resolve(all[key])]))
}

function hex(value: string | undefined) {
  // SAFETY: the pattern verifies a six- or eight-digit hex color; alpha is dropped for hue checks.
  return value && /^#[\da-f]{6}(?:[\da-f]{2})?$/i.test(value) ? (value.slice(0, 7) as HexColor) : undefined
}

function start(input: { themeId: string; fallback?: boolean }) {
  return createThemeState({
    themeId: input.themeId,
    scheme: "dark",
    systemMode: "dark",
    defaultTheme: oc2,
    bundled,
    ...(input.fallback === false ? {} : { fallbackId: "s2-dark", initialThemes: { "s2-dark": theme } }),
  })
}

function applied(effects: readonly ThemeEffect[]) {
  return effects.flatMap((effect) => (effect.type === "apply-theme" ? [effect.id] : []))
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

  test.each(["light", "dark"] as const)("%s text and code colors meet WCAG AA where they render", (mode) => {
    const resolved = tokens(mode)
    const failures = (
      [
        ["v2-text-text-base", "v2-background-bg-deep"],
        ["v2-text-text-muted", "v2-background-bg-deep"],
        ["v2-text-text-faint", "v2-background-bg-deep"],
        ["v2-text-text-faint", "v2-background-bg-base"],
        ["text-weak", "v2-background-bg-deep"],
        ["syntax-comment", "background-stronger"],
        ["syntax-type", "background-stronger"],
        ["syntax-string", "background-stronger"],
        ["syntax-keyword", "background-stronger"],
      ] as const
    ).flatMap(([foreground, background]) => {
      const ratio = contrastRatio(hex(resolved[foreground])!, hex(resolved[background])!)
      return ratio >= 4.5 ? [] : [`${foreground} on ${background}: ${ratio.toFixed(2)}`]
    })
    expect(failures).toEqual([])
  })

  test("a fresh window applies and caches S2Code Dark without waiting for an import", () => {
    const initial = start({ themeId: "s2-dark" })
    expect(applied(initial.effects)).toEqual(["s2-dark"])
    expect(initial.effects.some((effect) => effect.type === "cache-theme" && effect.id === "s2-dark")).toBeTrue()
    expect(initial.effects.some((effect) => effect.type === "load-theme")).toBeFalse()
  })

  test("a failed import or a theme that never arrives falls back to S2Code Dark", () => {
    const loading = start({ themeId: "nightowl" })
    const load = loading.effects.find((effect) => effect.type === "load-theme")
    expect(load?.type === "load-theme" && load.id).toBe("nightowl")
    if (load?.type !== "load-theme") return
    const failed = transitionTheme(
      loading.state,
      { type: "theme.load.failed", id: "nightowl", attempt: load.attempt },
      bundled,
    )
    expect(selectThemeId(failed.state, bundled)).toBe("s2-dark")
    expect(applied(failed.effects)).toEqual(["s2-dark"])

    const missing = transitionTheme(start({ themeId: "plugin-theme" }).state, { type: "settled" }, bundled)
    expect(selectThemeId(missing.state, bundled)).toBe("s2-dark")
    expect(applied(missing.effects)).toEqual(["s2-dark"])
  })

  test("an explicit oc-2 stays synchronous and uncached", () => {
    const initial = start({ themeId: "oc-2" })
    expect(applied(initial.effects)).toEqual(["oc-2"])
    expect(initial.effects.some((effect) => effect.type === "cache-theme")).toBeFalse()
  })

  test("withdrawing a theme registered over S2Code Dark restores the built-in one", () => {
    const replacement: DesktopTheme = { ...theme, name: "Plugin S2" }
    const initial = start({ themeId: "s2-dark" })
    const registered = transitionTheme(initial.state, { type: "theme.registered", theme: replacement }, bundled)
    expect(registered.state.themes["s2-dark"]).toBe(replacement)
    expect(registered.effects).toContainEqual(expect.objectContaining({ type: "apply-theme", theme: replacement }))

    const withdrawn = transitionTheme(registered.state, { type: "theme.unregistered", theme: replacement }, bundled)
    expect(withdrawn.state.themes["s2-dark"]).toBe(theme)
    expect(selectThemeId(withdrawn.state, bundled)).toBe("s2-dark")
    expect(withdrawn.effects).toContainEqual(expect.objectContaining({ type: "apply-theme", id: "s2-dark", theme }))

    const builtIn = transitionTheme(initial.state, { type: "theme.unregistered", theme }, bundled)
    expect(builtIn.state).toBe(initial.state)
    expect(builtIn.effects).toEqual([])
  })

  test("without a fallback the machine keeps OpenCode's oc-2 behavior", () => {
    const missing = transitionTheme(
      start({ themeId: "plugin-theme", fallback: false }).state,
      { type: "settled" },
      bundled,
    )
    expect(selectThemeId(missing.state, bundled)).toBe("oc-2")
    expect(applied(missing.effects)).toEqual(["oc-2"])

    const unloaded = start({ themeId: "s2-dark", fallback: false })
    expect(unloaded.effects.some((effect) => effect.type === "load-theme" && effect.id === "s2-dark")).toBeTrue()
  })
})
