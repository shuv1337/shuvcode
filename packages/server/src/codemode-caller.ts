import { Agent } from "@opencode/core/agent"
import type { Instance } from "@opencode/core/instance/service"
import { Session } from "@opencode/core/session"
import { InvalidRequestError } from "@opencode/protocol/errors"
import { Effect, Option } from "effect"
import { missingSession } from "./handlers/session-error.js"

type PermissionRule = NonNullable<Session.Info["permissions"]>[number]

const sameRule = (left: PermissionRule, right: PermissionRule) =>
  left.action === right.action && left.resource === right.resource && left.effect === right.effect

function sameRules(left: Session.Info["permissions"], right: Session.Info["permissions"]) {
  const a = left ?? []
  const b = right ?? []
  return a.length === b.length && a.every((rule, index) => sameRule(rule, b[index]!))
}

function sameLocation(left: Session.Info["location"], right: Session.Info["location"]) {
  return left.directory === right.directory && left.workspaceID === right.workspaceID
}

/** Exact stored agent, permissions and location: a Code Mode caller and target with the same effective access. */
export function sameEffectiveSessionAccess(caller: Session.Info, target: Session.Info) {
  return (
    target.agent === caller.agent &&
    sameLocation(caller.location, target.location) &&
    sameRules(caller.permissions, target.permissions)
  )
}

/** The trailing suffix of rules that are all deny rules. Nothing before them can override a deny in this suffix. */
export function trailingDenyRules(rules: Session.Info["permissions"]) {
  const list = rules ?? []
  const deny: PermissionRule[] = []
  for (let index = list.length - 1; index >= 0; index--) {
    const rule = list[index]!
    if (rule.effect !== "deny") break
    deny.push(rule)
  }
  return deny
}

/** Resolves an agent from a session's Location without waiting for plugin activation. */
export const resolveCodeModeAgent = (
  instances: Instance.Interface,
  info: Session.Info,
  agentID: Agent.ID | undefined = info.agent,
) =>
  Effect.gen(function* () {
    const agents = yield* Effect.serviceOption(Agent.Service)
    if (Option.isNone(agents)) return undefined
    return yield* agents.value.resolve(agentID)
  }).pipe(
    instances.provide(info),
    Effect.catchTag("FileSystem.DirectoryNotFoundError", () => Effect.succeed(undefined)),
  )

/**
 * A Code Mode caller may target its own session, a session with the same effective access, or a descendant whose
 * stored permissions keep every caller deny in a trailing deny-only suffix. No agent rule or earlier session rule can
 * override a deny in that suffix, so no wildcard or action-glob comparison is needed.
 */
export const requireCodeModeTargetFor = (session: Session.Interface, instances: Instance.Interface) =>
  Effect.fnUntraced(function* (callerID: Session.ID, targetID: Session.ID) {
    const caller = yield* session.get(callerID).pipe(Effect.catchTag("Session.NotFoundError", missingSession))
    const target = yield* session.get(targetID).pipe(Effect.catchTag("Session.NotFoundError", missingSession))
    const denied = () =>
      new InvalidRequestError({
        message: "opencode:// cannot target a session with wider permissions than the calling session.",
      })
    if (target.id === caller.id) return target
    if (!sameLocation(caller.location, target.location)) return yield* denied()
    if (sameEffectiveSessionAccess(caller, target)) return target

    const seen = new Set<Session.ID>([target.id])
    let parentID = target.parentID
    let descendant = false
    while (parentID !== undefined && !seen.has(parentID)) {
      if (parentID === caller.id) {
        descendant = true
        break
      }
      seen.add(parentID)
      const parent = yield* session
        .get(parentID)
        .pipe(Effect.catchTag("Session.NotFoundError", () => Effect.succeed(undefined)))
      parentID = parent?.parentID
    }
    if (!descendant) return yield* denied()

    const callerAgent = yield* resolveCodeModeAgent(instances, caller)
    if (!callerAgent)
      return yield* new InvalidRequestError({
        message: "opencode:// cannot verify the calling agent's permissions.",
      })
    const callerDenies = [
      ...callerAgent.permissions.filter((rule) => rule.effect === "deny"),
      ...(caller.permissions ?? []).filter((rule) => rule.effect === "deny"),
    ]
    if (callerDenies.length > 0) {
      const trailing = trailingDenyRules(target.permissions)
      if (!callerDenies.every((rule) => trailing.some((candidate) => sameRule(rule, candidate)))) return yield* denied()
    }
    return target
  })

/** Copies only deny rules from the current agent onto the session before an agent switch. */
export const preserveCodeModeAgentDenies = Effect.fnUntraced(function* (
  session: Session.Interface,
  instances: Instance.Interface,
  info: Session.Info,
  nextAgent: Agent.ID,
) {
  const current = yield* resolveCodeModeAgent(instances, info)
  if (!current)
    return yield* new InvalidRequestError({
      message: "opencode:// cannot verify the current agent's permissions.",
    })
  if (current.id === nextAgent) return
  const existing = info.permissions ?? []
  const denies = current.permissions.filter(
    (rule) => rule.effect === "deny" && !existing.some((present) => sameRule(present, rule)),
  )
  if (denies.length === 0) return
  yield* session
    .setPermissions({ sessionID: info.id, permissions: [...denies, ...existing] })
    .pipe(Effect.catchTag("Session.NotFoundError", missingSession))
})
