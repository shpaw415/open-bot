import { isDeepStrictEqual } from "node:util"
import { type Db, type DesktopMove, vikingProviderReady } from "@open-bot/db"
import { userKey } from "../env"
import { resolveVikingProvider } from "../key-vault"
import { sha256 } from "../passwords"
import { vikingUserKey } from "../viking-user"
import { readExport } from "./files"
import { type DesktopNode, desktopInventory } from "./fleet"
import { handoffSearch, isHandoffNonce, matchesHandoffMemory } from "./memory"
import { fields } from "./operator-files"
import { inspectDesktops } from "./preflight"
import { binding, unavailable } from "./protocol"
import { desktopRoutes } from "./routes"
import { findMemory } from "./service-http"

type Approval = {
  move: DesktopMove & { state: "committed" }
  digest: string
  revision: number
  expiresAt: number
  workspaceSha256: string
  memorySha256: string
}

// A committed move is necessary but cannot authorize a probe by itself.
// Pin the operator's independent approval for this one running revision.
export function handoffAccess(
  db: Db,
  nodes: readonly DesktopNode[],
  input: unknown,
  current: () => boolean,
) {
  fields(input, [
    "move",
    "digest",
    "revision",
    "expiresAt",
    "workspaceSha256",
    "memorySha256",
  ])
  const { move, digest, revision, expiresAt, workspaceSha256, memorySha256 } =
    input as Approval
  const { grants } = desktopInventory(db.placement, nodes)
  const grant = grants.get(digest)
  if (
    grants.size !== 1 ||
    !grant ||
    !grant.routes.has("files") ||
    !grant.routes.has("memory") ||
    grant.revision !== revision ||
    !Number.isSafeInteger(expiresAt) ||
    expiresAt > Date.now() + 15 * 60_000 ||
    ![workspaceSha256, memorySha256].every(
      (hash) => typeof hash === "string" && /^[a-f0-9]{64}$/.test(hash),
    ) ||
    workspaceSha256 === memorySha256
  )
    throw unavailable()
  const { owner, generation, node } = grant
  const desktop = db.desktop(owner)
  const password = desktop?.opencodePassword
  const key = desktop?.vikingKey
  const provider = resolveVikingProvider(db, owner)?.value
  if (!password || !key || !vikingProviderReady(provider ?? null))
    throw unavailable()
  let retired = false
  function authorized() {
    if (retired) return false
    try {
      const team = db.getSetting("team_config")
      const user = db.userById(owner)
      const latest = db.desktop(owner)
      const row = db.placement.activeByGeneration(generation)
      const committed = db.placement.moveByGeneration(generation)
      if (
        current() &&
        Date.now() < expiresAt &&
        (team === null || JSON.parse(team)?.mode === "personal") &&
        user &&
        !user.disabled &&
        !user.mustChangePassword &&
        latest?.opencodePassword === password &&
        latest?.vikingKey === key &&
        committed?.state === "committed" &&
        committed.personalMemory !== null &&
        committed.owner === owner &&
        committed.destination === node &&
        isDeepStrictEqual(committed, move) &&
        row &&
        row.desired === "running" &&
        row.observed === "running" &&
        row.revision === revision &&
        binding(row) === digest &&
        isDeepStrictEqual(resolveVikingProvider(db, owner)?.value, provider)
      )
        return true
    } catch {
      // A failed recheck permanently retires the probe.
    }
    retired = true
    return false
  }
  if (!authorized()) throw unavailable()
  return { grant, authorized, password, key, workspaceSha256, memorySha256 }
}

// Different digests alone cannot prove independence. The memory marker
// has a fixed prefix even when the operator accidentally reused one UUID.
export function matchesHandoffWorkspace(
  bytes: Buffer,
  workspaceSha256: string,
  memorySha256: string,
) {
  const nonce = bytes.toString("utf8")
  return (
    isHandoffNonce(nonce) &&
    sha256(nonce) === workspaceSha256 &&
    sha256(`${handoffSearch.query} ${nonce}`) !== memorySha256
  )
}

export async function verifyHandoff(
  db: Db,
  nodes: readonly DesktopNode[],
  input: unknown,
  current: () => boolean,
) {
  const { grant, authorized, password, key, workspaceSha256, memorySha256 } =
    handoffAccess(db, nodes, input, current)
  const { owner, generation } = grant
  const [status] = await inspectDesktops(
    {
      activeByGeneration: db.placement.activeByGeneration,
      password: (id) => (id === owner && authorized() ? password : null),
    },
    nodes,
    authorized,
  )
  if (status !== "ready" || !authorized()) throw unavailable()

  const routes = desktopRoutes(db.placement, (_node, _digest, service) => {
    const peer = grant.routes.get(service)
    if (!peer || (service !== "files" && service !== "memory"))
      throw unavailable()
    return peer
  })
  try {
    const target = { owner, generation, authorized }
    const fileSignal = AbortSignal.timeout(15000)
    const file = await routes.open({
      ...target,
      service: "files",
      signal: fileSignal,
    })
    try {
      const bytes = await readExport(
        file,
        "desktop-handoff.txt",
        fileSignal,
        authorized,
        36,
      )
      if (!matchesHandoffWorkspace(bytes, workspaceSha256, memorySha256))
        throw unavailable()
    } finally {
      file.close()
    }
    const scoped = vikingUserKey(key)
    const signal = AbortSignal.timeout(15000)
    const memory = await routes.open({ ...target, service: "memory", signal })
    try {
      const reply = await findMemory(
        memory,
        { key: scoped, peer: `user-${userKey(owner)}` },
        signal,
        JSON.stringify(handoffSearch),
        authorized,
      )
      if (
        reply.status !== 200 ||
        !matchesHandoffMemory(reply.body, memorySha256, [key, scoped]) ||
        !authorized()
      )
        throw unavailable()
    } finally {
      memory.close()
    }
  } finally {
    routes.shutdown()
  }
}
