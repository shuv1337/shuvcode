import { resolveChannel } from "./utils"
import { PROJECT_URL, PRODUCT_NAME, resolveIdentity } from "../src/main/identity"

const arg = process.argv[2]

const channel = arg === "dev" || arg === "beta" || arg === "prod" ? arg : resolveChannel()

const identity = resolveIdentity(channel, true)

const summary = `Open source AI coding agent${channel !== "prod" ? ` (${channel})` : ""}`

const xml = `<?xml version="1.0" encoding="UTF-8"?>
<component type="desktop-application">
  <id>${identity.appID}</id>

  <metadata_license>CC0-1.0</metadata_license>
  <project_license>MIT</project_license>

  <name>${identity.appName}</name>
  <summary>${summary}</summary>

  <developer id="dev.shuv">
    <name>shuv1337</name>
  </developer>

  <description>
    <p>
      ${PRODUCT_NAME} is an open source agent that helps you write and run code with any AI model.
    </p>
  </description>

  <launchable type="desktop-id">${identity.appID}.desktop</launchable>

  <content_rating type="oars-1.1" />

  <url type="bugtracker">${PROJECT_URL}/issues</url>
  <url type="homepage">${PROJECT_URL}</url>
  <url type="vcs-browser">${PROJECT_URL}</url>
</component>
`

await Bun.write(`resources/${identity.appID}.metainfo.xml`, xml)

console.log(`Generated metainfo for ${channel} at resources/${identity.appID}.metainfo.xml`)
