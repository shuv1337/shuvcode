export * as Skill from "./skill.js"

import { Schema } from "effect"
import { optional } from "./schema.js"
import { AbsolutePath } from "./schema.js"
import { ephemeral, inventory } from "./event.js"
import { Plugin } from "./plugin.js"

export const ID = Schema.String.pipe(Schema.brand("Skill.ID"), Schema.annotate({ identifier: "Skill.ID" }))
export type ID = typeof ID.Type

export const Name = Schema.String.pipe(Schema.brand("Skill.Name"), Schema.annotate({ identifier: "Skill.Name" }))
export type Name = typeof Name.Type

export interface DirectorySource extends Schema.Schema.Type<typeof DirectorySource> {}
export const DirectorySource = Schema.Struct({
  type: Schema.tag("directory"),
  path: AbsolutePath,
}).annotate({ identifier: "Skill.DirectorySource" })

export interface UrlSource extends Schema.Schema.Type<typeof UrlSource> {}
export const UrlSource = Schema.Struct({
  type: Schema.tag("url"),
  url: Schema.String,
}).annotate({ identifier: "Skill.UrlSource" })

export interface Info extends Schema.Schema.Type<typeof Info> {}
export const Info = Schema.Struct({
  id: ID,
  name: Name,
  description: Schema.String.pipe(optional),
  autoinvoke: Schema.Boolean.pipe(optional),
  path: AbsolutePath,
  content: Schema.String.annotate({
    description: "The SKILL.md body. Empty for a skill whose body loads on demand, such as an MCP skill.",
  }),
}).annotate({ identifier: "Skill.Info" })

export interface Discovery extends Schema.Schema.Type<typeof Discovery> {}
export const Discovery = Schema.Struct({
  sources: Schema.Array(
    Schema.Struct({
      type: Schema.Literals(["config-directory", "configured", "claude", "agents", "remote"]),
      roots: Schema.Array(
        Schema.Struct({
          path: Schema.String.annotate({
            description: "A local path, a remote cache root name, or [redacted] for a sensitive source.",
          }),
          exists: Schema.Boolean.annotate({ description: "Whether this path was a directory at scan time." }),
        }),
      ),
      indexStatus: Schema.Literals(["loaded", "failed"]).pipe(optional).annotate({
        description: "Whether a remote catalog index was read successfully, even if no roots were downloaded.",
      }),
    }),
  ),
  rejected: Schema.Array(
    Schema.Struct({
      path: Schema.String.pipe(optional).annotate({
        description:
          "Local path or path relative to the remote catalog cache directory. Omitted for sensitive sources.",
      }),
      reason: Schema.Literals([
        "hidden",
        "ignored-directory",
        "depth-limit",
        "unreadable-directory",
        "unreadable-file",
        "empty-file",
        "markdown",
        "frontmatter",
        "duplicate-id",
      ]),
    }),
  ),
  plugins: Schema.Array(
    Schema.Struct({
      id: Plugin.ID,
      status: Schema.Literals(["active", "failed"]),
    }),
  ).annotate({ description: "Plugins known to have registered a skill transform." }),
}).annotate({ identifier: "Skill.Discovery" })

const Updated = ephemeral({ type: "skill.updated", schema: {} })
export const Event = { Updated, Definitions: inventory(Updated) }

export interface EmbeddedSource extends Schema.Schema.Type<typeof EmbeddedSource> {}
export const EmbeddedSource = Schema.Struct({
  type: Schema.tag("embedded"),
  skill: Schema.suspend(() => Info),
}).annotate({ identifier: "Skill.EmbeddedSource" })

export type Source = DirectorySource | UrlSource | EmbeddedSource
export const Source = Object.assign(
  Schema.Union([DirectorySource, UrlSource, EmbeddedSource]).pipe(
    Schema.toTaggedUnion("type"),
    Schema.annotate({ identifier: "Skill.Source" }),
  ),
  {
    equals: (a: Source, b: Source) => {
      if (a.type !== b.type) return false
      if (a.type === "directory" && b.type === "directory") return a.path === b.path
      if (a.type === "url" && b.type === "url") return a.url === b.url
      if (a.type === "embedded" && b.type === "embedded") return a.skill.id === b.skill.id
      return false
    },
    key: (source: Source) =>
      source.type === "directory"
        ? `directory:${source.path}`
        : source.type === "url"
          ? `url:${source.url}`
          : `embedded:${source.skill.id}`,
  },
)
