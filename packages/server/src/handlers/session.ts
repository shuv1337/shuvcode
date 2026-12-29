import { Agent } from "@opencode/core/agent"
import { Command } from "@opencode/core/command"
import { Instance } from "@opencode/core/instance/service"
import { Session } from "@opencode/core/session"
import { SessionStats } from "@opencode/core/session/stats"
import { SessionTitle } from "@opencode/core/session/title"
import { SessionTransfer } from "@opencode/core/session/transfer"
import { InstructionEntry } from "@opencode/core/session/instruction-entry"
import { Form } from "@opencode/core/form"
import { DateTime, Effect, Stream } from "effect"
import { HttpServerResponse } from "effect/http"
import { HttpApiBuilder, HttpApiSchema } from "effect/http-api"
import { SessionMediaMessageResponse } from "@opencode/protocol/groups/message"
import { SessionMediaInboxResponse } from "@opencode/protocol/groups/session"
import { Api } from "../api"
import { SessionPromptPayload } from "@opencode/protocol/groups/session"
import { wantsMediaRefs } from "../media-uri"
import {
  ConflictError,
  CommandExecutionError,
  CommandNotFoundError,
  FormAlreadySettledError,
  FormInvalidAnswerError,
  FormNotFoundError,
  InvalidRequestError,
  InvalidCursorError,
  MessageNotFoundError,
  ServiceUnavailableError,
  SessionBusyError,
  SkillNotFoundError,
} from "@opencode/protocol/errors"
import { AbsolutePath } from "@opencode/core/schema"
import { locationErrors } from "../location"
import { failedMessageDecode, failedSnapshot, missingMessage, missingSession, skillLoadFailed } from "./session-error"

import { FileSystem } from "@opencode/core/filesystem"
import { SessionContextUsage } from "@opencode/core/session/context-usage"

import { SessionAsset } from "@opencode/core/session/asset"
import { Flag } from "@opencode/core/flag"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Global } from "@opencode/util/global"
import { CodeModeCaller } from "../internal"

const promptErrors = {
  "Session.AttachmentError": (error: Session.AttachmentError) =>
    new InvalidRequestError({ message: error.message, field: "files" }),
  "Session.SkillNotFoundError": (error: Session.SkillNotFoundError) =>
    new InvalidRequestError({ message: `Skill not found: ${error.skill}`, field: "skills" }),
  "Skill.LoadError": skillLoadFailed,
}

function missingForm(id: Form.ID) {
  return new FormNotFoundError({ id, message: `Form not found: ${id}` })
}

type PermissionRule = NonNullable<Session.Info["permissions"]>[number]

function sameRule(left: PermissionRule, right: PermissionRule) {
  return left.action === right.action && left.resource === right.resource && left.effect === right.effect
}

function sameRules(left: Session.Info["permissions"], right: Session.Info["permissions"]) {
  const a = left ?? []
  const b = right ?? []
  return a.length === b.length && a.every((rule, index) => sameRule(rule, b[index]!))
}

function sameLocation(left: Session.Info["location"], right: Session.Info["location"]) {
  return left.directory === right.directory && left.workspaceID === right.workspaceID
}

/** A Code Mode caller may only act on its own session or one with the same effective permissions, agent, and location. */
function sameEffectiveSessionAccess(caller: Session.Info, target: Session.Info) {
  return (
    target.id === caller.id ||
    (target.agent === caller.agent &&
      sameLocation(caller.location, target.location) &&
      sameRules(caller.permissions, target.permissions))
  )
}

export const requireCodeModeTargetFor = (session: Session.Interface, instances: Instance.Interface) =>
  Effect.fnUntraced(function* (callerID: Session.ID, targetID: Session.ID) {
    const caller = yield* session.get(callerID).pipe(Effect.catchTag("Session.NotFoundError", missingSession))
    const target = yield* session.get(targetID).pipe(Effect.catchTag("Session.NotFoundError", missingSession))
    if (sameEffectiveSessionAccess(caller, target)) return target
    const denied = () =>
      new InvalidRequestError({
        message: "opencode:// cannot target a session with wider permissions than the calling session.",
      })
    if (!sameLocation(caller.location, target.location)) return yield* denied()
    const agent = (info: Session.Info) =>
      Effect.gen(function* () {
        const agents = yield* Agent.Service
        return yield* agents.resolve(info.agent)
      }).pipe(
        instances.provide(info),
        Effect.catchTag("FileSystem.DirectoryNotFoundError", () => Effect.succeed(undefined)),
      )
    const callerAgent = yield* agent(caller)
    if (!callerAgent)
      return yield* new InvalidRequestError({ message: "opencode:// cannot verify the calling agent's permissions." })
    const targetAgent = yield* agent(target)
    const rules = [
      ...(targetAgent?.permissions ?? [{ action: "*", resource: "*", effect: "deny" as const }]),
      ...(target.permissions ?? []),
    ]
    const denies = [...(caller.permissions ?? []), ...callerAgent.permissions].filter((r) => r.effect === "deny")
    const covers = (d: PermissionRule) => {
      let idx = -1
      for (let i = rules.length - 1; i >= 0; i--) {
        const r = rules[i]!
        if (
          r.effect === "deny" &&
          (r.action === "*" || r.action === d.action) &&
          (r.resource === "*" || r.resource === d.resource)
        ) {
          idx = i
          break
        }
      }
      if (idx === -1) return false
      return rules.slice(idx + 1).every((n) => n.effect === "deny" || (n.action !== "*" && d.action !== "*" && n.action !== d.action))
    }
    if (!denies.every(covers)) return yield* denied()
    const seen = new Set<Session.ID>([target.id])
    let parent = target.parentID
    while (parent !== undefined && !seen.has(parent)) {
      if (parent === caller.id) return target
      seen.add(parent)
      parent = (yield* session.get(parent).pipe(Effect.catchTag("Session.NotFoundError", () => Effect.succeed(undefined))))
        ?.parentID
    }
    return yield* denied()
  })

export const SessionHandler = HttpApiBuilder.group(Api, "server.session", (handlers) =>
  Effect.gen(function* () {
    const session = yield* Session.Service
    const transfer = yield* SessionTransfer.Service
    const instructions = yield* InstructionEntry.Service
    const instances = yield* Instance.Service
    const assets = yield* SessionAsset.Service
    const global = yield* Global.Service
    const locations = yield* LocationServiceMap.Service
    // The route has no Location of its own, so the flag is read from the server's base configuration, as machines' is.
    const assetsEnabled = Flag.enabled("session_asset").pipe(
      Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(global.config) }))),
      Effect.orElseSucceed(() => false),
    )
    const requireSession = (sessionID: Session.ID) =>
      session.get(sessionID).pipe(Effect.catchTag("Session.NotFoundError", missingSession))
    const withLiveLocation = <A, R>(
      info: Session.Info,
      effect: Effect.Effect<A, Session.NotFoundError | Session.MessageDecodeError, R>,
    ) =>
      Effect.gen(function* () {
        const read = effect.pipe(
          Effect.catchTag("Session.NotFoundError", missingSession),
          Effect.catchTag("Session.MessageDecodeError", failedMessageDecode),
        )
        if (instances.live && !(yield* instances.live(info))) return yield* read
        return yield* read.pipe(
          instances.provide(info),
          Effect.catchIf(
            (error): error is FileSystem.DirectoryNotFoundError => error instanceof FileSystem.DirectoryNotFoundError,
            () => read,
          ),
        )
      })
    const requireOwnedForm = Effect.fnUntraced(function* (sessionID: Form.Info["sessionID"], formID: Form.ID) {
      const form = yield* Form.Service
      const info = yield* form.get(formID).pipe(Effect.catchTag("Form.NotFoundError", () => missingForm(formID)))
      if (info.sessionID !== sessionID) return yield* missingForm(formID)
      return { form, info }
    })
    const busySession = (error: Session.BusyError) =>
      new SessionBusyError({
        sessionID: error.sessionID,
        message: `Session is busy: ${error.sessionID}`,
      })
    const closedSession = (error: Session.ClosedError) =>
      new ConflictError({
        resource: error.sessionID,
        message: error.message,
      })
    const pendingMutation = (effect: ReturnType<typeof session.cancelInbox>, conflict: string) =>
      effect.pipe(
        Effect.catchTag("Session.NotFoundError", missingSession),
        Effect.catchTag(
          "Session.InboxConflictError",
          (error) => new ConflictError({ resource: error.inboxID, message: `${conflict}: ${error.inboxID}` }),
        ),
        Effect.as(HttpApiSchema.NoContent.make()),
      )
    const requireCodeModeTarget = requireCodeModeTargetFor(session, instances)
    // Switching to another agent through opencode:// must not drop deny rules from the agent being left.
    // Read the currently loaded agent state and fail closed if it cannot be resolved.
    const preserveAgentRestrictions = Effect.fnUntraced(function* (info: Session.Info, nextAgent?: Agent.ID) {
      const current = yield* Effect.gen(function* () {
        const agents = yield* Agent.Service
        return yield* agents.resolve(info.agent)
      }).pipe(
        instances.provide(info),
        Effect.catchTag("FileSystem.DirectoryNotFoundError", () =>
          Effect.fail(
            new InvalidRequestError({ message: "opencode:// cannot verify the current agent's permissions." }),
          ),
        ),
      )
      if (!current)
        return yield* new InvalidRequestError({
          message: "opencode:// cannot verify the current agent's permissions.",
        })
      if (nextAgent !== undefined && current.id === nextAgent) return
      const existing = info.permissions ?? []
      const denies = current.permissions.filter(
        (rule) => rule.effect === "deny" && !existing.some((present) => sameRule(present, rule)),
      )
      if (denies.length === 0) return
      yield* session
        .setPermissions({ sessionID: info.id, permissions: [...denies, ...existing] })
        .pipe(Effect.catchTag("Session.NotFoundError", missingSession))
    })

    return handlers
      .handle(
        "session.list",
        Effect.fnUntraced(function* (ctx) {
          return yield* session
            .list(ctx.query)
            .pipe(
              Effect.catchTag(
                "Session.InvalidListCursorError",
                (error) => new InvalidCursorError({ message: error.message }),
              ),
            )
        }),
      )
      .handle(
        "session.stats",
        Effect.fnUntraced(function* (ctx) {
          const timezone = ctx.query.timezone ?? "UTC"
          yield* Effect.try({
            try: () => new Intl.DateTimeFormat("en-US", { timeZone: timezone }),
            catch: () => new InvalidRequestError({ message: `Invalid time zone: ${timezone}` }),
          })
          return {
            data: yield* SessionStats.get({
              from: ctx.query.from,
              to: ctx.query.to,
              projectID: ctx.query.project,
              timezone,
              tools: ctx.query.tools,
            }).pipe(
              Effect.mapError(() => new InvalidRequestError({ message: "Stats range must end after it starts" })),
            ),
          }
        }),
      )
      .handle(
        "session.create",
        Effect.fnUntraced(function* (ctx) {
          const caller = yield* CodeModeCaller
          if (caller !== undefined) {
            if (ctx.payload.permissions !== undefined)
              return yield* new InvalidRequestError({ message: "opencode:// cannot set session permissions." })
            if (ctx.payload.parentID !== undefined && ctx.payload.parentID !== caller)
              return yield* new InvalidRequestError({
                message: "opencode:// can only create sessions under the calling session.",
                kind: "Payload",
                field: "parentID",
              })
            if (ctx.payload.id !== undefined) {
              const existing = yield* session
                .get(ctx.payload.id)
                .pipe(Effect.catchTag("Session.NotFoundError", () => Effect.succeed(undefined)))
              if (existing && existing.parentID !== caller)
                return yield* new InvalidRequestError({
                  message: "opencode:// cannot reuse an existing session with another parent.",
                  kind: "Payload",
                  field: "id",
                })
            }
          }
          const parentID = caller ?? ctx.payload.parentID
          return {
            data: yield* session
              .create({
                id: ctx.payload.id,
                title: ctx.payload.title,
                agent: ctx.payload.agent,
                model: ctx.payload.model,
                metadata: ctx.payload.metadata,
                permissions: ctx.payload.permissions,
                ...(parentID === undefined
                  ? { location: ctx.payload.location ?? { directory: AbsolutePath.make(process.cwd()) } }
                  : { parentID }),
              })
              .pipe(
                Effect.catchTag("Session.NotFoundError", missingSession),
                Effect.catchTag(
                  "Session.FolderNotFoundError",
                  (error) => new InvalidRequestError({ message: error.message }),
                ),
              ),
          }
        }),
      )
      .handle(
        "session.import",
        Effect.fnUntraced(function* (ctx) {
          return {
            data: yield* transfer
              .import({
                data: { info: ctx.payload.info, messages: ctx.payload.messages },
                location: ctx.payload.location ?? { directory: AbsolutePath.make(process.cwd()) },
              })
              .pipe(
                Effect.catchTag("Session.NotFoundError", missingSession),
                Effect.catchTag(
                  "SessionTransfer.ImportConflictError",
                  (error) =>
                    new ConflictError({
                      message: `Session already exists: ${error.sessionID}`,
                      resource: error.sessionID,
                    }),
                ),
                Effect.catchTag(
                  "SessionTransfer.MessageConflictError",
                  // Only the message IDs conflict; the destination session row was never created.
                  (error) =>
                    new ConflictError({
                      message: `Session messages already exist: ${error.sessionID}`,
                      resource: error.sessionID,
                    }),
                ),
              ),
          }
        }),
      )
      .handle(
        "session.export",
        Effect.fnUntraced(function* (ctx) {
          return {
            data: yield* transfer
              .export({ sessionID: ctx.params.sessionID, sanitize: ctx.query.sanitize })
              .pipe(
                Effect.catchTag("Session.NotFoundError", missingSession),
                Effect.catchTag("Session.MessageDecodeError", failedMessageDecode),
              ),
          }
        }),
      )
      .handle(
        "session.active",
        Effect.fnUntraced(function* () {
          const active = yield* session.active
          return {
            data: Object.fromEntries(Array.from(active, (sessionID) => [sessionID, { type: "running" as const }])),
          }
        }),
      )
      .handle(
        "session.get",
        Effect.fnUntraced(function* (ctx) {
          return {
            data: yield* session
              .get(ctx.params.sessionID)
              .pipe(Effect.catchTag("Session.NotFoundError", missingSession)),
          }
        }),
      )
      .handle(
        "session.view",
        Effect.fnUntraced(function* (ctx) {
          yield* session
            .view({ sessionID: ctx.params.sessionID, idle: DateTime.toEpochMillis(ctx.payload.idle) })
            .pipe(Effect.catchTag("Session.NotFoundError", missingSession))
          return HttpApiSchema.NoContent.make()
        }),
      )
      .handle(
        "session.remove",
        Effect.fnUntraced(function* (ctx) {
          yield* session.remove(ctx.params.sessionID).pipe(Effect.catchTag("Session.NotFoundError", missingSession))
          return HttpApiSchema.NoContent.make()
        }),
      )
      .handle(
        "session.environment",
        Effect.fnUntraced(function* (ctx) {
          yield* session
            .environment({ sessionID: ctx.params.sessionID, variables: ctx.payload.variables })
            .pipe(Effect.catchTag("Session.NotFoundError", missingSession))
          return HttpApiSchema.NoContent.make()
        }),
      )
      .handle(
        "session.fork",
        Effect.fnUntraced(function* (ctx) {
          const caller = yield* CodeModeCaller
          if (caller !== undefined) {
            const callerSession = yield* requireSession(caller)
            const target = yield* requireSession(ctx.params.sessionID)
            if (!sameEffectiveSessionAccess(callerSession, target))
              return yield* new InvalidRequestError({
                message: "opencode:// cannot fork a session with wider permissions than the calling session.",
              })
          }
          return {
            data: yield* session.fork({ sessionID: ctx.params.sessionID, before: ctx.payload.before }).pipe(
              Effect.catchTag("Session.NotFoundError", missingSession),
              Effect.catchTag("Session.MessageNotFoundError", missingMessage),
              Effect.catchTag(
                "Session.ForkEmptyError",
                (error) => new InvalidRequestError({ message: error.message, kind: "empty_session" }),
              ),
            ),
          }
        }),
      )
      .handle(
        "session.side.create",
        Effect.fnUntraced(function* (ctx) {
          return {
            data: yield* session.createSide({ sessionID: ctx.params.sessionID, question: ctx.payload.question }).pipe(
              Effect.catchIf(
                (error) => error._tag !== "Session.NotFoundError",
                (error) =>
                  new InvalidRequestError({
                    message: error.message,
                    ...(error._tag === "Session.ForkEmptyError" ? { kind: "empty_session" } : {}),
                  }),
              ),
              Effect.catchTag("Session.NotFoundError", missingSession),
            ),
          }
        }),
      )
      .handle(
        "session.side.list",
        Effect.fnUntraced(function* (ctx) {
          return {
            data: yield* session
              .listSides(ctx.params.sessionID)
              .pipe(Effect.catchTag("Session.NotFoundError", missingSession)),
          }
        }),
      )
      .handle(
        "session.side.metadata",
        Effect.fnUntraced(function* (ctx) {
          const info = yield* requireSession(ctx.params.sessionID)
          const mainSessionID = info.fork && (yield* session.sideParent(info.id))
          return { data: mainSessionID ? { mainSessionID, agent: info.agent, model: info.model } : null }
        }),
      )
      .handle(
        "session.switchAgent",
        Effect.fnUntraced(function* (ctx) {
          const caller = yield* CodeModeCaller
          if (caller !== undefined) {
            const info = yield* requireCodeModeTarget(caller, ctx.params.sessionID)
            yield* preserveAgentRestrictions(info, ctx.payload.agent)
          }
          yield* session
            .switchAgent({ sessionID: ctx.params.sessionID, agent: ctx.payload.agent })
            .pipe(Effect.catchTag("Session.NotFoundError", missingSession))
          return HttpApiSchema.NoContent.make()
        }),
      )
      .handle(
        "session.switchModel",
        Effect.fnUntraced(function* (ctx) {
          yield* session
            .switchModel({ sessionID: ctx.params.sessionID, model: ctx.payload.model })
            .pipe(Effect.catchTag("Session.NotFoundError", missingSession))
          return HttpApiSchema.NoContent.make()
        }),
      )
      .handle(
        "session.update",
        Effect.fnUntraced(function* (ctx) {
          if ((yield* CodeModeCaller) !== undefined && ctx.payload.permissions !== undefined)
            return yield* new InvalidRequestError({ message: "opencode:// cannot set session permissions." })
          const info = yield* requireSession(ctx.params.sessionID)
          if (ctx.payload.title !== undefined) {
            if (ctx.payload.title) {
              yield* session
                .rename({ sessionID: ctx.params.sessionID, title: ctx.payload.title })
                .pipe(Effect.catchTag("Session.NotFoundError", missingSession))
            } else {
              yield* SessionTitle.Service.use((title) => title.generate(ctx.params.sessionID)).pipe(
                instances.provide(info),
                locationErrors,
              )
            }
          }
          if (ctx.payload.metadata !== undefined)
            yield* session
              .setMetadata({ sessionID: ctx.params.sessionID, metadata: ctx.payload.metadata })
              .pipe(Effect.catchTag("Session.NotFoundError", missingSession))
          if (ctx.payload.permissions !== undefined)
            yield* session
              .setPermissions({ sessionID: ctx.params.sessionID, permissions: ctx.payload.permissions })
              .pipe(Effect.catchTag("Session.NotFoundError", missingSession))
          if (ctx.payload.archived !== undefined)
            yield* (ctx.payload.archived ? session.archive : session.unarchive)(ctx.params.sessionID).pipe(
              Effect.catchTag("Session.NotFoundError", missingSession),
            )
          return HttpApiSchema.NoContent.make()
        }),
      )
      .handle(
        "session.move",
        Effect.fnUntraced(function* (ctx) {
          yield* session
            .move({
              sessionID: ctx.params.sessionID,
              directory: ctx.payload.directory,
              delivery: ctx.payload.delivery,
            })
            .pipe(
              Effect.catchTag("Session.NotFoundError", missingSession),
              Effect.catchTag("Session.DestinationNotFoundError", (error) =>
                Effect.fail(new InvalidRequestError({ message: `Directory does not exist: ${error.directory}` })),
              ),
              Effect.catchTag("Session.DestinationNotDirectoryError", (error) =>
                Effect.fail(new InvalidRequestError({ message: `Not a directory: ${error.directory}` })),
              ),
              Effect.catchTag("Session.DestinationUnavailableError", (error) =>
                Effect.fail(new InvalidRequestError({ message: `Directory is unavailable: ${error.directory}` })),
              ),
            )
          return HttpApiSchema.NoContent.make()
        }),
      )
      .handle(
        "session.prompt",
        Effect.fnUntraced(function* (ctx) {
          const caller = yield* CodeModeCaller
          if (caller !== undefined) yield* requireCodeModeTarget(caller, ctx.params.sessionID)
          // The payload schema preserves unknown keys so they fail here before admission.
          const unknown = Object.entries(ctx.payload)
            .filter(
              ([key, value]) =>
                !Object.hasOwn(SessionPromptPayload.schema.fields, key) &&
                !(key === "sessionID" && value === ctx.params.sessionID),
            )
            .map(([key]) => key)
          if (unknown.length > 0)
            return yield* new InvalidRequestError({
              message: unknown
                .map((key) => {
                  if (key === "model")
                    return `Unknown key at ["model"]: prompts do not select a model; use session.switchModel or pass model when creating the session`
                  if (key === "sessionID")
                    return `Mismatched key at ["sessionID"]: body sessionID must match the path session ${ctx.params.sessionID}`
                  return `Unknown key at ${JSON.stringify([key])}`
                })
                .join("\n"),
              kind: "Payload",
              field: unknown[0],
            })
          return {
            data: yield* session
              .prompt({
                sessionID: ctx.params.sessionID,
                id: ctx.payload.id,
                text: ctx.payload.text,
                files: ctx.payload.files,
                agents: ctx.payload.agents,
                skills: ctx.payload.skills,
                metadata: ctx.payload.metadata,
                delivery: ctx.payload.delivery,
                resume: ctx.payload.resume,
              })
              .pipe(
                Effect.catchTag("Session.NotFoundError", missingSession),
                Effect.catchTag("Session.ClosedError", closedSession),
                Effect.catchTag("Session.PromptConflictError", (error) =>
                  Effect.fail(
                    new ConflictError({
                      message: `Prompt message ID conflicts with an existing durable record: ${error.messageID}`,
                      resource: error.messageID,
                    }),
                  ),
                ),
                Effect.catchTags(promptErrors),
                locationErrors,
              ),
          }
        }),
      )
      .handle(
        "session.command",
        Effect.fnUntraced(function* (ctx) {
          const caller = yield* CodeModeCaller
          if (caller !== undefined) {
            const info = yield* requireCodeModeTarget(caller, ctx.params.sessionID)
            const next = yield* Effect.gen(function* () {
              const commands = yield* Command.Service
              return yield* commands.agent(ctx.payload.name)
            }).pipe(instances.provide(info), Effect.catchTag("FileSystem.DirectoryNotFoundError", () => Effect.succeed(undefined)))
            if (next !== undefined) yield* preserveAgentRestrictions(info, next)
          }
          yield* session
            .command({
              sessionID: ctx.params.sessionID,
              command: ctx.payload.name,
              text: ctx.payload.text,
              files: ctx.payload.files,
              agents: ctx.payload.agents,
              skills: ctx.payload.skills,
              delivery: ctx.payload.delivery,
            })
            .pipe(
              Effect.catchTag("Session.NotFoundError", missingSession),
              Effect.catchTag("Command.NotFoundError", (error) =>
                Effect.fail(
                  new CommandNotFoundError({
                    command: error.command,
                    message: error.message,
                  }),
                ),
              ),
              Effect.catchTag("Command.ExecutionError", (error) =>
                Effect.fail(
                  new CommandExecutionError({
                    command: error.command,
                    message: error.message,
                  }),
                ),
              ),
              locationErrors,
            )
          return HttpApiSchema.NoContent.make()
        }),
      )
      .handle(
        "session.skill",
        Effect.fnUntraced(function* (ctx) {
          yield* session
            .skill({
              sessionID: ctx.params.sessionID,
              skill: ctx.payload.id,
              resume: ctx.payload.resume,
            })
            .pipe(
              Effect.catchTag("Session.NotFoundError", missingSession),
              Effect.catchTag("Session.ClosedError", closedSession),
              Effect.catchTag("Session.SkillNotFoundError", (error) =>
                Effect.fail(new SkillNotFoundError({ skill: error.skill, message: `Skill not found: ${error.skill}` })),
              ),
              Effect.catchTag("Skill.LoadError", skillLoadFailed),
              locationErrors,
            )
          return HttpApiSchema.NoContent.make()
        }),
      )
      .handle(
        "session.synthetic",
        Effect.fnUntraced(function* (ctx) {
          const caller = yield* CodeModeCaller
          if (caller !== undefined) yield* requireCodeModeTarget(caller, ctx.params.sessionID)
          const data = yield* session
            .synthetic({
              id: ctx.payload.id,
              sessionID: ctx.params.sessionID,
              text: ctx.payload.text,
              description: ctx.payload.description,
              metadata: ctx.payload.metadata,
              delivery: ctx.payload.delivery,
              resume: ctx.payload.resume,
            })
            .pipe(
              Effect.catchTag("Session.NotFoundError", missingSession),
              Effect.catchTag("Session.SyntheticConflictError", (error) =>
                Effect.fail(
                  new ConflictError({
                    message: `Synthetic input ID conflicts with an existing durable record: ${error.inputID}`,
                    resource: error.inputID,
                  }),
                ),
              ),
            )
          return { data }
        }),
      )
      .handle(
        "session.shell",
        Effect.fnUntraced(function* (ctx) {
          yield* session
            .shell({ sessionID: ctx.params.sessionID, id: ctx.payload.id, command: ctx.payload.command })
            .pipe(
              Effect.catchTag("Session.NotFoundError", missingSession),
              Effect.catchTag("Session.ClosedError", closedSession),
              Effect.catchTag("Session.ShellStartError", (error) =>
                Effect.fail(new ServiceUnavailableError({ message: error.message, service: "shell" })),
              ),
            )
          return HttpApiSchema.NoContent.make()
        }),
      )
      .handle(
        "session.compact",
        Effect.fnUntraced(function* (ctx) {
          return {
            data: yield* session
              .compact({ sessionID: ctx.params.sessionID, id: ctx.payload.id, delivery: ctx.payload.delivery })
              .pipe(
                Effect.catchTag("Session.NotFoundError", missingSession),
                Effect.catchTag("Session.ClosedError", closedSession),
                Effect.catchTag("Session.CompactionConflictError", (error) =>
                  Effect.fail(
                    new ConflictError({
                      message: `Compaction input ID conflicts with an existing durable record: ${error.inputID}`,
                      resource: error.inputID,
                    }),
                  ),
                ),
              ),
          }
        }),
      )
      .handle(
        "session.wait",
        Effect.fnUntraced(function* (ctx) {
          yield* session.wait(ctx.params.sessionID).pipe(Effect.catchTag("Session.NotFoundError", missingSession))
          return HttpApiSchema.NoContent.make()
        }),
      )
      .handle(
        "session.revert.stage",
        Effect.fnUntraced(function* (ctx) {
          yield* Effect.log("session.revert.stage", {
            sessionID: ctx.params.sessionID,
            messageID: ctx.payload.messageID,
            files: ctx.payload.files,
          })
          return {
            data: yield* session.revert
              .stage({ ...ctx.params, ...ctx.payload })
              .pipe(
                Effect.catchTag("Session.NotFoundError", missingSession),
                Effect.catchTag("Session.MessageNotFoundError", missingMessage),
                Effect.catchTag("Session.BusyError", busySession),
                Effect.catchTag("Snapshot.Error", failedSnapshot("stage session revert", ctx.params.sessionID)),
                locationErrors,
              ),
          }
        }),
      )
      .handle(
        "session.revert.clear",
        Effect.fnUntraced(function* (ctx) {
          yield* Effect.log("session.revert.clear", { sessionID: ctx.params.sessionID })
          yield* session.revert
            .clear(ctx.params.sessionID)
            .pipe(
              Effect.catchTag("Session.NotFoundError", missingSession),
              Effect.catchTag("Session.BusyError", busySession),
              Effect.catchTag("Snapshot.Error", failedSnapshot("clear session revert", ctx.params.sessionID)),
              locationErrors,
            )
          return HttpApiSchema.NoContent.make()
        }),
      )
      .handle(
        "session.revert.commit",
        Effect.fnUntraced(function* (ctx) {
          yield* Effect.log("session.revert.commit", { sessionID: ctx.params.sessionID })
          yield* session.revert
            .commit(ctx.params.sessionID)
            .pipe(
              Effect.catchTag("Session.NotFoundError", missingSession),
              Effect.catchTag("Session.BusyError", busySession),
            )
          return HttpApiSchema.NoContent.make()
        }),
      )
      .handle(
        "session.contextUsage",
        Effect.fnUntraced(function* (ctx) {
          const info = yield* requireSession(ctx.params.sessionID)
          return {
            data: yield* withLiveLocation(
              info,
              SessionContextUsage.get({
                sessionID: ctx.params.sessionID,
                topItems: ctx.query.topItems,
                includeText: ctx.query.includeText,
              }),
            ),
          }
        }),
      )
      .handle(
        "session.contextRaw",
        Effect.fnUntraced(function* (ctx) {
          const info = yield* requireSession(ctx.params.sessionID)
          return {
            data: yield* withLiveLocation(
              info,
              SessionContextUsage.raw({ sessionID: ctx.params.sessionID, includePrompt: ctx.query.includePrompt }),
            ),
          }
        }),
      )
      .handle(
        "session.asset",
        Effect.fnUntraced(function* (ctx) {
          // Off, nothing is indexed: the indexer only follows sessions this route listed.
          if (!(yield* assetsEnabled))
            return yield* new ServiceUnavailableError({
              message: "Session assets are off. Turn on the session_asset flag.",
              service: "session_asset",
            })
          return yield* assets.list(yield* requireSession(ctx.params.sessionID), ctx.query)
        }),
      )
      .handle(
        "session.context",
        Effect.fnUntraced(function* (ctx) {
          return {
            data: yield* session
              .context(ctx.params.sessionID)
              .pipe(
                Effect.catchTag("Session.NotFoundError", missingSession),
                Effect.catchTag("Session.MessageDecodeError", failedMessageDecode),
              ),
          }
        }),
      )
      .handle(
        "session.diff",
        Effect.fnUntraced(function* (ctx) {
          return {
            data: yield* session.diff({ sessionID: ctx.params.sessionID, ...ctx.query }).pipe(
              Effect.catchTag("Session.NotFoundError", missingSession),
              Effect.catchTag("Session.MessageNotFoundError", missingMessage),
              Effect.catchTag(
                "Session.TurnRangeError",
                (error) => new InvalidRequestError({ message: error.message, field: error.field }),
              ),
              Effect.catchTag("Snapshot.Error", failedSnapshot("diff session turn", ctx.params.sessionID)),
              locationErrors,
            ),
          }
        }),
      )
      .handle(
        "session.inbox.list",
        Effect.fnUntraced(function* (ctx) {
          if (wantsMediaRefs(ctx.request))
            return yield* HttpServerResponse.schemaJson(SessionMediaInboxResponse)({
              data: yield* session
                .inboxWithRefs(ctx.params.sessionID)
                .pipe(Effect.catchTag("Session.NotFoundError", missingSession)),
            }).pipe(Effect.orDie)
          return {
            data: yield* session
              .inbox(ctx.params.sessionID)
              .pipe(Effect.catchTag("Session.NotFoundError", missingSession)),
          }
        }),
      )
      .handle(
        "session.fencePrompt",
        Effect.fnUntraced(function* (ctx) {
          const data = yield* session.fencePrompt(ctx.params).pipe(
            Effect.catchTag("Session.NotFoundError", missingSession),
            Effect.catchTag(
              "Session.InboxConflictError",
              (error) =>
                new ConflictError({
                  resource: error.inboxID,
                  message:
                    error.reason === "changed"
                      ? "Inbox item changed concurrently; retry"
                      : "ID belongs to another session or input type",
                }),
            ),
          )
          return { data }
        }),
      )
      .handle(
        "session.inbox.cancel",
        Effect.fnUntraced(function* (ctx) {
          yield* session.cancelInbox({ sessionID: ctx.params.sessionID, inboxID: ctx.params.inboxID }).pipe(
            Effect.catchTag("Session.NotFoundError", missingSession),
            Effect.catchTag("Session.InboxConflictError", () => Effect.void),
          )
          return HttpApiSchema.NoContent.make()
        }),
      )
      .handle(
        "session.inbox.update",
        Effect.fnUntraced(function* (ctx) {
          return yield* pendingMutation(
            ctx.payload.delivery === "steer"
              ? session.steerInbox({ sessionID: ctx.params.sessionID, inboxID: ctx.params.inboxID })
              : session.queueInbox({ sessionID: ctx.params.sessionID, inboxID: ctx.params.inboxID }),
            `Pending input cannot change to ${ctx.payload.delivery}`,
          )
        }),
      )
      .handle(
        "session.instructions.entry.list",
        Effect.fnUntraced(function* (ctx) {
          yield* requireSession(ctx.params.sessionID)
          return { data: yield* instructions.list(ctx.params.sessionID) }
        }),
      )
      .handle(
        "session.instructions.entry.put",
        Effect.fnUntraced(function* (ctx) {
          yield* requireSession(ctx.params.sessionID)
          yield* instructions.put({ sessionID: ctx.params.sessionID, key: ctx.params.key, value: ctx.payload.value })
          return HttpApiSchema.NoContent.make()
        }),
      )
      .handle(
        "session.instructions.entry.remove",
        Effect.fnUntraced(function* (ctx) {
          yield* requireSession(ctx.params.sessionID)
          yield* instructions.remove({ sessionID: ctx.params.sessionID, key: ctx.params.key })
          return HttpApiSchema.NoContent.make()
        }),
      )
      .handle(
        "session.generate",
        Effect.fnUntraced(function* (ctx) {
          const result = yield* Effect.catchTags(
            session.generate({ sessionID: ctx.params.sessionID, ...ctx.payload }),
            { "Session.NotFoundError": missingSession, ...promptErrors },
            (error) => new ServiceUnavailableError({ message: error.message, service: "session generation" }),
          )
          return { data: result }
        }),
      )
      .handle(
        "session.log",
        Effect.fnUntraced(function* (ctx) {
          yield* session.get(ctx.params.sessionID).pipe(Effect.catchTag("Session.NotFoundError", missingSession))
          return session
            .log({ sessionID: ctx.params.sessionID, after: ctx.query.after, follow: ctx.query.follow })
            .pipe(Stream.orDie)
        }),
      )
      .handle(
        "session.interrupt",
        Effect.fnUntraced(function* (ctx) {
          yield* requireSession(ctx.params.sessionID)
          return { interrupted: yield* session.interrupt(ctx.params.sessionID, { resume: ctx.query.resume }) }
        }),
      )
      .handle(
        "session.background",
        Effect.fnUntraced(function* (ctx) {
          yield* session.background(ctx.params.sessionID).pipe(Effect.catchTag("Session.NotFoundError", missingSession))
          return HttpApiSchema.NoContent.make()
        }),
      )
      .handle(
        "session.message",
        Effect.fnUntraced(function* (ctx) {
          yield* session.get(ctx.params.sessionID).pipe(Effect.catchTag("Session.NotFoundError", missingSession))
          if (wantsMediaRefs(ctx.request)) {
            const message = yield* session.messageWithRefs(ctx.params)
            if (message)
              return yield* HttpServerResponse.schemaJson(SessionMediaMessageResponse)({ data: message }).pipe(
                Effect.orDie,
              )
          } else {
            const message = yield* session.message(ctx.params)
            if (message) return { data: message }
          }
          return yield* new MessageNotFoundError({
            sessionID: ctx.params.sessionID,
            messageID: ctx.params.messageID,
            message: `Message not found: ${ctx.params.messageID}`,
          })
        }),
      )
      .handle(
        "session.form.list",
        Effect.fnUntraced(function* (ctx) {
          const form = yield* Form.Service
          return { data: yield* form.list({ sessionID: ctx.params.sessionID }) }
        }),
      )
      .handle(
        "session.form.create",
        Effect.fnUntraced(function* (ctx) {
          const form = yield* Form.Service
          const created = yield* form
            .create({
              id: ctx.payload.id,
              sessionID: ctx.params.sessionID,
              title: ctx.payload.title,
              metadata: ctx.payload.metadata,
              fields: ctx.payload.fields,
            })
            .pipe(
              Effect.catchTags({
                "Form.AlreadyExistsError": (error) => new ConflictError({ resource: error.id, message: error.message }),
                "Form.InvalidFormError": (error) =>
                  new InvalidRequestError({ message: error.message, field: "fields" }),
              }),
            )
          return { data: created }
        }),
      )
      .handle(
        "session.form.get",
        Effect.fnUntraced(function* (ctx) {
          const owned = yield* requireOwnedForm(ctx.params.sessionID, ctx.params.formID)
          const state = yield* owned.form
            .state(ctx.params.formID)
            .pipe(Effect.catchTag("Form.NotFoundError", () => missingForm(ctx.params.formID)))
          return { data: { ...owned.info, state } }
        }),
      )
      .handle(
        "session.form.reply",
        Effect.fnUntraced(function* (ctx) {
          const owned = yield* requireOwnedForm(ctx.params.sessionID, ctx.params.formID)
          yield* owned.form.reply({ id: ctx.params.formID, answer: ctx.payload.answer }).pipe(
            Effect.catchTags({
              "Form.AlreadySettledError": (error) =>
                new FormAlreadySettledError({ id: error.id, message: error.message }),
              "Form.InvalidAnswerError": (error) =>
                new FormInvalidAnswerError({ id: error.id, message: error.message }),
              "Form.NotFoundError": () => missingForm(ctx.params.formID),
            }),
          )
          return HttpApiSchema.NoContent.make()
        }),
      )
      .handle(
        "session.form.cancel",
        Effect.fnUntraced(function* (ctx) {
          const owned = yield* requireOwnedForm(ctx.params.sessionID, ctx.params.formID)
          yield* owned.form.cancel(ctx.params.formID, { message: ctx.query.message }).pipe(
            Effect.catchTags({
              "Form.AlreadySettledError": (error) =>
                new FormAlreadySettledError({ id: error.id, message: error.message }),
              "Form.NotFoundError": () => missingForm(ctx.params.formID),
            }),
          )
          return HttpApiSchema.NoContent.make()
        }),
      )
  }),
)
