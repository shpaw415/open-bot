import type { Db, User } from "@open-bot/db"
import { clearModelVariants } from "./effort"
import { selectionError } from "./inference-selection"
import { retiredChatModel } from "./model-lifecycle"
import { getTeamConfig } from "./team"

export type ChatPick = {
  providerID: string
  modelID: string
  scope: "thread" | "default"
}

type ConnectedModel = {
  providerID: string
  modelID: string
  variants: string[]
}

// Keep the full model suffix (including namespaced IDs) and show only literal
// catalog identifiers in an approval. Never render an agent-supplied label.
export function chatPick(
  target: unknown,
  scope: ChatPick["scope"],
): ChatPick | null {
  if (
    typeof target !== "string" ||
    target.length > 512 ||
    !/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9@_+.~:/-]+$/.test(target)
  )
    return null
  const slash = target.indexOf("/")
  return {
    providerID: target.slice(0, slash),
    modelID: target.slice(slash + 1),
    scope,
  }
}

export function chatModelRequests(
  db: Db,
  owner: string,
  authenticate: () => User | null,
  catalog: (user: User) => Promise<ConnectedModel[]>,
  applyDefault: (pick: ChatPick) => Promise<boolean>,
  changed: (sessionId: string) => void,
) {
  function state(sessionId: string, pick: ChatPick) {
    const user = authenticate()
    if (!user || user.id !== owner || user.disabled || user.mustChangePassword)
      return null
    const desktop = db.desktop(owner)
    const team = getTeamConfig(db)
    if (
      !desktop ||
      (team.mode === "team" && team.lockModelPicker && user.role !== "admin") ||
      db.sandboxBySession(sessionId) ||
      db.councilMemberBySession(owner, sessionId) ||
      retiredChatModel(pick.providerID, pick.modelID) ||
      selectionError(db, owner, pick)
    )
      return null
    const thread =
      pick.scope === "thread" ? db.threadModel(owner, sessionId) : null
    const revision = JSON.stringify([
      team.mode,
      team.providers.chat,
      desktop.selectedProvider,
      desktop.selectedModel,
      desktop.thinkingEffort,
      thread?.providerId,
      thread?.modelId,
      thread?.effort,
    ])
    return {
      user,
      revision,
      effort: pick.scope === "thread" ? thread?.effort : desktop.thinkingEffort,
    }
  }

  // Read the same connected catalog as the picker at both request and approval.
  // Recheck the cookie, policy and selection after all asynchronous reads.
  async function review(sessionId: string, pick: ChatPick) {
    const before = state(sessionId, pick)
    if (!before) return null
    const models = await catalog(before.user)
    const model = models.find(
      (m) => m.providerID === pick.providerID && m.modelID === pick.modelID,
    )
    if (!model || state(sessionId, pick)?.revision !== before.revision)
      return null
    return {
      revision: before.revision,
      async save() {
        const fresh = state(sessionId, pick)
        if (!fresh || fresh.revision !== before.revision)
          return "refused" as const
        const effort =
          fresh.effort && model.variants.includes(fresh.effort)
            ? fresh.effort
            : null
        clearModelVariants(owner)
        if (pick.scope === "thread") {
          db.setThreadModel({
            userId: owner,
            sessionId,
            providerId: pick.providerID,
            modelId: pick.modelID,
            effort,
          })
          changed(sessionId)
        } else {
          db.setModel(owner, pick.providerID, pick.modelID)
          db.setThinkingEffort(owner, effort)
          changed("")
          if (!(await applyDefault(pick).catch(() => false)))
            return "pending-sync" as const
        }
        return "saved" as const
      },
    }
  }
  return { review }
}
