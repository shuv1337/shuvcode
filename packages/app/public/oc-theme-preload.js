;(function () {
  // Storage access throws where localStorage is blocked; treat that as nothing stored.
  var read = function (key) {
    try {
      return localStorage.getItem(key)
    } catch (e) {
      return null
    }
  }

  var themeId = read("opencode-theme-id") || "s2-dark"

  var scheme = read("opencode-color-scheme") || "dark"
  var isDark = scheme === "dark" || (scheme === "system" && matchMedia("(prefers-color-scheme: dark)").matches)
  var mode = isDark ? "dark" : "light"

  // S2Code Dark is the default theme; its deep background is checked against the theme file in theme-preload.test.ts.
  var s2 = themeId === "s2-dark"
  var fallback = s2 ? (isDark ? "#121923" : "#eff2f9") : isDark ? "#080808" : "#fafafa"
  // A custom theme's cached background, so the page keeps its colour until the bundle applies the theme.
  var cachedBg = themeId === "oc-2" || s2 ? null : read("opencode-theme-bg-" + mode)
  var background = cachedBg || fallback

  document.documentElement.dataset.theme = themeId
  document.documentElement.dataset.colorScheme = mode
  document.documentElement.style.backgroundColor = background

  // Update theme-color meta tag to match app color scheme
  var metas = document.querySelectorAll("meta[name='theme-color']")
  if (metas.length > 0) metas[0].setAttribute("content", background)

  if (themeId === "oc-2") return

  var css = read("opencode-theme-css-" + mode)
  // A first start has no cached colors yet: paint S2Code Dark's deep background until the theme applies.
  if (!css && s2) css = "--v2-background-bg-deep:" + background + ";"
  if (css) {
    var style = document.createElement("style")
    style.id = "oc-theme-preload"
    style.textContent =
      ":root{color-scheme:" +
      mode +
      ";--text-mix-blend-mode:" +
      (isDark ? "plus-lighter" : "multiply") +
      ";" +
      css +
      "}"
    document.head.appendChild(style)
  }
})()
