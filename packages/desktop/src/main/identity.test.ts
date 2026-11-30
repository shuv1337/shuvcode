import { expect, test } from "bun:test"
import { cliVersionPath, isCollidingDevShortcut, resolveIdentity } from "./identity"

test.each([
  {
    channel: "dev",
    packaged: true,
    appName: "Shuvcode Dev",
    appID: "dev.shuv.shuvcode.desktop.dev",
    appUserModelID: "dev.shuv.shuvcode.desktop.dev",
  },
  {
    channel: "beta",
    packaged: true,
    appName: "Shuvcode Beta",
    appID: "dev.shuv.shuvcode.desktop.beta",
    appUserModelID: "dev.shuv.shuvcode.desktop.beta",
  },
  {
    channel: "prod",
    packaged: true,
    appName: "Shuvcode",
    appID: "dev.shuv.shuvcode.desktop",
    appUserModelID: "dev.shuv.shuvcode.desktop",
  },
  {
    channel: "local",
    packaged: false,
    appName: "Shuvcode Dev",
    appID: "dev.shuv.shuvcode.desktop.dev",
    appUserModelID: "dev.shuv.shuvcode.desktop.local",
  },
  {
    channel: "dev",
    packaged: false,
    appName: "Shuvcode Dev",
    appID: "dev.shuv.shuvcode.desktop.dev",
    appUserModelID: "dev.shuv.shuvcode.desktop.local",
  },
] as const)(
  "identity for $channel (packaged=$packaged) isolates unpackaged AUMID from installed channels",
  ({ channel, packaged, appName, appID, appUserModelID }) => {
    expect(resolveIdentity(channel, packaged)).toEqual({ appName, appID, appUserModelID })
  },
)

test.each([
  ["resources/shuvcode-cli", "resources/shuvcode-cli.version"],
  ["resources\\shuvcode-cli-dev.exe", "resources\\shuvcode-cli-dev.version"],
])("records the version beside %s", (executable, version) => {
  expect(cliVersionPath(executable)).toBe(version)
})

const installedExe = "C:\\Users\\user\\AppData\\Local\\Programs\\dev.shuv.shuvcode.desktop.dev\\Shuvcode Dev.exe"

const devElectron = "D:\\repo\\node_modules\\electron\\dist\\electron.exe"

test.each([
  {
    name: "unpackaged Electron.lnk claiming the installed dev AUMID",
    shortcut: { appUserModelId: "dev.shuv.shuvcode.desktop.dev", target: devElectron },
    expected: true,
  },
  {
    name: "case-insensitive AUMID match",
    shortcut: { appUserModelId: "Dev.Shuv.Shuvcode.Desktop.Dev", target: devElectron },
    expected: true,
  },
  {
    name: "unpackaged Electron.lnk with the isolated local AUMID",
    shortcut: { appUserModelId: "dev.shuv.shuvcode.desktop.local", target: devElectron },
    expected: false,
  },
  {
    name: "unrelated app shortcut",
    shortcut: { appUserModelId: "com.example.other", target: devElectron },
    expected: false,
  },
  {
    name: "shortcut without an AUMID",
    shortcut: { target: devElectron },
    expected: false,
  },
  {
    name: "shortcut targeting the installed executable itself",
    shortcut: { appUserModelId: "dev.shuv.shuvcode.desktop.dev", target: installedExe.toLowerCase() },
    expected: false,
  },
])("isCollidingDevShortcut returns $expected for $name", ({ shortcut, expected }) => {
  expect(isCollidingDevShortcut(shortcut, "dev.shuv.shuvcode.desktop.dev", installedExe)).toBe(expected)
})
