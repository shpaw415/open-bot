import { isDeepStrictEqual } from "node:util"
import { type Db, type DesktopMove, vikingProviderReady } from "@open-bot/db"
import { userKey } from "../env"
import { resolveVikingProvider } from "../key-vault"
import { sha256 } from "../passwords"
import { vikingUserKey } from "../viking-user"
import { readExport } from "./files"
import { type DesktopNode, desktopInventory } from "./fleet"
import {
  chatFingerprint,
  checkHandoffThread,
  handoffThreadReady,
} from "./handoff-chat"
import { handoffSearch, isHandoffNonce, matchesHandoffMemory } from "./memory"
import { fields } from "./operator-files"
import { inspectDesktops } from "./preflight"
import { binding, unavailable } from "./protocol"
import { desktopRoutes } from "./routes"
import { findMemory, readHistory } from "./service-http"

type Target = {
  digest: string
  revision: number
  expiresAt: number
}
type Approval = Target & {
  move: DesktopMove & { state: "committed" }
  workspaceSha256: string
  memorySha256: string
}

const targetFields = ["digest", "revision", "expiresAt"]
const fingerprint = /^[a-f0-9]{64}$/

function handoffTarget(
  db: Db,
  nodes: readonly DesktopNode[],
  { digest, revision, expiresAt }: Target,
  current: () => boolean,
  thread?: string,
) {
  const { grants } = desktopInventory(db.placement, nodes)
  const grant = grants.get(digest)
  if (
    grants.size !== 1 ||
    !grant ||
    !grant.routes.has("memory") ||
    grant.revision !== revision ||
    !Number.isSafeInteger(expiresAt) ||
    expiresAt > Date.now() + 15 * 60_000
  )
    throw unavailable()
  const { owner, generation } = grant
  const desktop = db.desktop(owner)
  const password = desktop?.opencodePassword
  const key = desktop?.vikingKey
  if (!password || !key) throw unavailable()
  let retired = false
  function authorized() {
    if (retired) return false
    try {
      const team = db.getSetting("team_config")
      const user = db.userById(owner)
      const latest = db.desktop(owner)
      const row = db.placement.activeByGeneration(generation)
      if (
        current() &&
        Date.now() < expiresAt &&
        (team === null || JSON.parse(team)?.mode === "personal") &&
        user &&
        !user.disabled &&
        !user.mustChangePassword &&
        latest?.opencodePassword === password &&
        latest?.vikingKey === key &&
        row &&
        row.desired === "running" &&
        row.observed === "running" &&
        row.revision === revision &&
        binding(row) === digest &&
        !row.teamStorage &&
        (thread === undefined || handoffThreadReady(db, owner, thread))
      )
        return true
    } catch {
      // A failed recheck permanently retires the probe.
    }
    retired = true
    return false
  }
  if (!authorized()) throw unavailable()
  return { grant, authorized, password, key }
}

async function readHandoffChat(
  db: Db,
  { grant, authorized, password }: ReturnType<typeof handoffTarget>,
  source: string,
  thread: string,
) {
  const { owner, generation } = grant
  const routes = desktopRoutes(db.placement, (_node, _digest, service) => {
    const peer = grant.routes.get(service)
    if (!peer || service !== "chat") throw unavailable()
    return peer
  })
  const signal = AbortSignal.timeout(30000)
  const current = () => !signal.aborted && authorized()
  try {
    return await chatFingerprint(
      db,
      owner,
      source,
      thread,
      current,
      async (query) => {
        const stream = await routes.open({
          owner,
          generation,
          authorized: current,
          service: "chat",
          signal,
        })
        try {
          return await readHistory(stream, password, signal, query)
        } finally {
          stream.close()
        }
      },
    )
  } finally {
    routes.shutdown()
  }
}

export async function captureHandoffChat(
  db: Db,
  nodes: readonly DesktopNode[],
  input: unknown,
  current: () => boolean,
) {
  fields(input, [...targetFields, "thread"])
  const approval = input as Target & { thread: string }
  checkHandoffThread(approval.thread)
  const target = handoffTarget(db, nodes, approval, current, approval.thread)
  return readHandoffChat(db, target, target.grant.generation, approval.thread)
}

// A committed move is necessary but cannot authorize a probe by itself.
// Pin the operator's independent approval for this one running revision.
export function handoffAccess(
  db: Db,
  nodes: readonly DesktopNode[],
  input: unknown,
  current: () => boolean,
  withChat = false,
) {
  fields(input, [
    ...targetFields,
    "move",
    "workspaceSha256",
    "memorySha256",
    ...(withChat ? ["thread", "chatSha256"] : []),
  ])
  const approval = input as Approval & { thread: string; chatSha256: string }
  const { move, workspaceSha256, memorySha256, thread, chatSha256 } = approval
  if (withChat) checkHandoffThread(thread)
  const {
    grant,
    authorized: active,
    password,
    key,
  } = handoffTarget(db, nodes, approval, current, withChat ? thread : undefined)
  const hashes = [workspaceSha256, memorySha256]
  if (withChat) hashes.push(chatSha256)
  if (
    !grant.routes.has("files") ||
    !hashes.every(
      (hash) => typeof hash === "string" && fingerprint.test(hash),
    ) ||
    new Set(hashes).size !== hashes.length
  )
    throw unavailable()
  const { owner, generation, node } = grant
  const provider = resolveVikingProvider(db, owner)?.value
  if (!vikingProviderReady(provider ?? null)) throw unavailable()
  let retired = false
  function authorized() {
    if (retired) return false
    try {
      const committed = db.placement.moveByGeneration(generation)
      if (
        active() &&
        committed?.state === "committed" &&
        committed.personalMemory !== null &&
        committed.owner === owner &&
        committed.destination === node &&
        isDeepStrictEqual(committed, move) &&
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
  return {
    grant,
    authorized,
    password,
    key,
    workspaceSha256,
    memorySha256,
    chat: withChat ? { source: move.source, thread, chatSha256 } : null,
  }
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
  withChat = false,
) {
  const access = handoffAccess(db, nodes, input, current, withChat)
  const {
    grant,
    authorized,
    password,
    key,
    workspaceSha256,
    memorySha256,
    chat,
  } = access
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

  if (
    chat &&
    ((await readHandoffChat(db, access, chat.source, chat.thread)) !==
      chat.chatSha256 ||
      !authorized())
  )
    throw unavailable()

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
