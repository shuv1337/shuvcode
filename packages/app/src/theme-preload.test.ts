import { beforeEach, describe, expect, spyOn, test } from "bun:test"
import type { DesktopTheme } from "@opencode/ui/theme/types"
import { resolveThemeVariantV2 } from "@opencode/ui/theme/v2/resolve"

const src = await Bun.file(new URL("../public/oc-theme-preload.js", import.meta.url)).text()

const s2Dark: DesktopTheme = await Bun.file(new URL("../../ui/src/theme/themes/s2-dark.json", import.meta.url)).json()

const run = () => Function(src)()

const setSystemDark = (matches: boolean) =>
  Object.defineProperty(window, "matchMedia", {
    // SAFETY: the preload script only reads `matches` from the media query result.
    value: () => ({ matches }) as MediaQueryList,
    configurable: true,
  })

beforeEach(() => {
  document.head.innerHTML = ""
  document.documentElement.removeAttribute("data-theme")
  document.documentElement.removeAttribute("data-color-scheme")
  document.documentElement.style.removeProperty("background-color")
  localStorage.clear()
  setSystemDark(false)
})

describe("theme preload", () => {
  test.each([
    { stored: undefined, systemDark: false, scheme: "dark" },
    { stored: "dark", systemDark: false, scheme: "dark" },
    { stored: "light", systemDark: true, scheme: "light" },
    { stored: "system", systemDark: true, scheme: "dark" },
    { stored: "system", systemDark: false, scheme: "light" },
  ] as const)(
    "paints the default S2Code Dark theme in $scheme for stored scheme $stored (system dark: $systemDark)",
    ({ stored, systemDark, scheme }) => {
      setSystemDark(systemDark)

      if (stored) localStorage.setItem("opencode-color-scheme", stored)
      run()

      expect(document.documentElement.dataset.theme).toBe("s2-dark")
      expect(document.documentElement.dataset.colorScheme).toBe(scheme)
      expect(document.documentElement.style.backgroundColor).toBe(deepBackground(scheme))
    },
  )

  test.each(["light", "dark"] as const)("paints S2Code Dark's deep background on a first %s start", (scheme) => {
    localStorage.setItem("opencode-color-scheme", scheme)
    run()

    const style = document.getElementById("oc-theme-preload")?.textContent
    expect(style).toContain(`color-scheme:${scheme}`)
    expect(style).toContain(`--v2-background-bg-deep:${deepBackground(scheme)};`)
  })

  test("prefers the cached S2Code Dark css over the first-start background", () => {
    localStorage.setItem("opencode-color-scheme", "dark")
    localStorage.setItem("opencode-theme-css-dark", "--background-base:#010203;")
    run()

    const style = document.getElementById("oc-theme-preload")?.textContent
    expect(style).toContain("--background-base:#010203;")
    expect(style).not.toContain("--v2-background-bg-deep")
  })

  test("treats blocked storage as nothing stored", () => {
    const getItem = spyOn(localStorage, "getItem").mockImplementation(() => {
      throw new DOMException("denied", "SecurityError")
    })

    try {
      run()
    } finally {
      getItem.mockRestore()
    }

    expect(document.documentElement.dataset.theme).toBe("s2-dark")
    expect(document.documentElement.dataset.colorScheme).toBe("dark")
    expect(document.documentElement.style.backgroundColor).toBe(deepBackground("dark"))
    expect(document.getElementById("oc-theme-preload")?.textContent).toContain("--v2-background-bg-deep")
  })

  test.each([
    { scheme: "light", background: "#fafafa" },
    { scheme: "dark", background: "#080808" },
  ])("keeps the neutral $scheme background for another stored theme", ({ scheme, background }) => {
    localStorage.setItem("opencode-theme-id", "nightowl")
    localStorage.setItem("opencode-color-scheme", scheme)
    run()

    expect(document.documentElement.dataset.theme).toBe("nightowl")
    expect(document.documentElement.style.backgroundColor).toBe(background)
    expect(document.getElementById("oc-theme-preload")).toBeNull()
  })

  test.each([
    { scheme: "light", background: "#fafafa" },
    { scheme: "dark", background: "#080808" },
  ])("keeps the OpenCode $scheme background for a stored oc-2 theme", ({ scheme, background }) => {
    localStorage.setItem("opencode-theme-id", "oc-2")
    localStorage.setItem("opencode-color-scheme", scheme)
    localStorage.setItem(`opencode-theme-css-${scheme}`, "--background-base:#010203;")
    run()

    expect(document.documentElement.dataset.theme).toBe("oc-2")
    expect(document.documentElement.style.backgroundColor).toBe(background)
    expect(document.getElementById("oc-theme-preload")).toBeNull()
  })

  test.each([
    { scheme: undefined, key: "opencode-theme-css-dark", css: "--background-base:#010203;", expected: "dark" },
    { scheme: "light", key: "opencode-theme-css-light", css: "--background-base:#fff;", expected: "light" },
  ])("restores the cached $expected css of a custom theme", ({ scheme, key, css, expected }) => {
    localStorage.setItem("opencode-theme-id", "nightowl")

    if (scheme) localStorage.setItem("opencode-color-scheme", scheme)
    localStorage.setItem(key, css)
    run()

    expect(document.documentElement.dataset.theme).toBe("nightowl")
    expect(document.documentElement.dataset.colorScheme).toBe(expected)
    expect(document.getElementById("oc-theme-preload")?.textContent).toContain(css)
  })

  test.each([
    { scheme: "light", cached: "#f6f8fa" },
    { scheme: "dark", cached: "#04060b" },
  ])("paints a custom theme's cached $scheme background", ({ scheme, cached }) => {
    localStorage.setItem("opencode-theme-id", "github")
    localStorage.setItem("opencode-color-scheme", scheme)
    localStorage.setItem(`opencode-theme-bg-${scheme}`, cached)
    run()

    expect(document.documentElement.style.backgroundColor).toBe(cached)
  })

  test("falls back to the default background when a custom theme has none cached", () => {
    localStorage.setItem("opencode-theme-id", "github")
    localStorage.setItem("opencode-color-scheme", "dark")
    run()

    expect(document.documentElement.style.backgroundColor).toBe("#080808")
  })

  test("ignores a cached background on the default theme", () => {
    localStorage.setItem("opencode-color-scheme", "dark")
    localStorage.setItem("opencode-theme-bg-dark", "#04060b")
    run()

    expect(document.documentElement.style.backgroundColor).toBe(deepBackground("dark"))
  })
})

// The S2Code Dark root background the theme context paints once it loads.
function deepBackground(mode: "light" | "dark") {
  const tokens = resolveThemeVariantV2(s2Dark[mode], mode === "dark")

  const resolve = (value: string): string =>
    value.startsWith("var(--") ? resolve(tokens[value.slice(6, -1)]!) : value.slice(0, 7)

  return resolve(tokens["v2-background-bg-deep"]!)
}
