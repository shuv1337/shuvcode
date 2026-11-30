import { expect, test } from "bun:test"
import { binaryPath, parseRegistration } from "./bootstrap"
import { RemoteCli } from "../remote-cli"

test("ignores stopped services and registrations that do not match the healthy endpoint", () => {
  const registration = { url: "http://127.0.0.1:1234", password: "secret", version: "2.0.0", pid: 42 }
  const frame = `OPENCODE_SSH_REGISTRATION_BEGIN\n${JSON.stringify(registration)}\nOPENCODE_SSH_REGISTRATION_END\n`
  expect(parseRegistration(`OPENCODE_SSH_STATUS=stopped\n${frame}`)).toBeUndefined()
  expect(parseRegistration(`OPENCODE_SSH_STATUS=http://127.0.0.1:9999\n${frame}`)).toBeUndefined()
  expect(
    parseRegistration(
      `OPENCODE_SSH_STATUS=${registration.url}\nOPENCODE_SSH_REGISTRATION_BEGIN\ninvalid\nOPENCODE_SSH_REGISTRATION_END\n`,
    ),
  ).toBeUndefined()
})

test("rejects unsafe versions and platforms in remote installation paths", () => {
  expect(() => binaryPath('2.0.0"; whoami')).toThrow()
  expect(() => RemoteCli.installScript({ version: '2.0.0"; whoami', source: { type: "registry" } })).toThrow()
  expect(() => RemoteCli.archiveUrl("linux-x64;whoami", "2.0.0")).toThrow()
})

test.each([
  "linux-x64-baseline",
  "linux-arm64",
  "linux-x64-baseline-musl",
  "linux-arm64-musl",
  "darwin-x64-baseline",
  "darwin-arm64",
])("chooses Shuvcode's npm archive for %s", (target) => {
  expect(RemoteCli.archiveUrl(target, "2.4.2-shuv.3")).toBe(
    `https://registry.npmjs.org/shuvcode-${target}/-/shuvcode-${target}-2.4.2-shuv.3.tgz`,
  )
})
