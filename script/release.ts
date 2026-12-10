#!/usr/bin/env bun

import { $ } from "bun"
import {
  assertNewerThanLatest,
  NotNewerError,
  PACKAGE,
  publishDispatch,
  REF,
  REPOSITORY,
} from "@opencode/script/release"
import { parseArgs } from "util"

const { values, positionals } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    channel: { type: "string", short: "c" },
    "skip-desktop": { type: "boolean", default: false },
    print: { type: "boolean", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
  allowPositionals: true,
})

const usage = `Usage: ./script/release.ts <version> [--channel <dist-tag>] [--skip-desktop] [--print]

Dispatches .github/workflows/publish.yml on ${REPOSITORY} from ${REF}, the only ref
Shuvcode releases from. Versions are <upstream>-shuv.<n>, for example 2.5.0-shuv.1;
other channels also take their preview builds, 0.0.0-<channel>-<build>. A latest
release must be newer than ${PACKAGE}@latest on npm. Shows the ${REF} commit the
release will build and asks before dispatching.

Options:
  -c, --channel <tag>  npm dist-tag (default: latest)
      --skip-desktop   Publish without Desktop assets (emergency releases only)
      --print          Print the gh command and exit without dispatching`

if (values.help) {
  console.log(usage)
  process.exit(0)
}

const version = positionals[0]
if (version === undefined || positionals.length > 1) {
  console.error(usage)
  process.exit(1)
}

const dispatch = publishDispatch({ version, channel: values.channel, desktop: !values["skip-desktop"] })
if (dispatch.channel === "latest") {
  const failure = await assertNewerThanLatest(version).then(
    () => undefined,
    (error: unknown) => error,
  )
  // Only a registry that couldn't be read is tolerated, and only when printing.
  if (failure !== undefined) {
    if (!values.print || failure instanceof NotNewerError) throw failure
    console.warn(
      `Not checked against ${PACKAGE}@latest: ${failure instanceof Error ? failure.message : String(failure)}`,
    )
  }
}
console.log(`gh ${dispatch.args.join(" ")}`)
if (values.print) process.exit(0)

const head = (await $`gh api repos/${REPOSITORY}/commits/${REF} --jq .sha`.text()).trim()
const answer = prompt(
  `Release ${version} on channel ${dispatch.channel} from ${REPOSITORY}@${REF} (${head}), ${values["skip-desktop"] ? "without" : "with"} Desktop? [y/N]`,
)
if (answer?.trim().toLowerCase() !== "y" && answer?.trim().toLowerCase() !== "yes") {
  console.log("Release cancelled")
  process.exit(0)
}

await $`gh ${dispatch.args}`
console.log(`Dispatched the ${version} release; follow it with gh run list --repo ${REPOSITORY} --workflow publish.yml`)
