// Offline controller utility. Only a separately authenticated, operator-owned
// Unix relay may reach a private working copy of the verified memory volume.
import { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import { dirname, join } from "node:path"
import { readBoundedBytes } from "../apps/control/src/body-limit"
import {
  fields,
  operatorFile,
  operatorInput,
  parseOperatorJson,
} from "../apps/control/src/nodes/operator-files"
import { sha256 } from "../apps/control/src/passwords"
import { SHARED_VIKING_ROOT_KEY_SETTING } from "../apps/control/src/runtime-keys"
import { projectAccountId } from "../apps/control/src/viking-projects"
import type { VikingIndexEmbedding } from "../apps/control/src/viking-startup"
import { COMPANY_ACCOUNT_ID } from "../apps/control/src/viking-uri"
import {
  vikingAccountId,
  vikingUserId,
  vikingUserKey,
} from "../apps/control/src/viking-user"
import { memoryMode, sharedVolume } from "./backup-fleet"
import { checkEmbedding } from "./copy-desktop-storage"
import { canonical, check, identity, privateDirectory } from "./offline-storage"
import { restoreNodeStorage, type VerifiedNode } from "./restore-node-storage"
import { machine } from "./standby-ssh"

type Approval = {
  action:
    | "rotate-personal"
    | "verify-personal"
    | "verify-managed"
    | "verify-company"
  scope: string
  verifySha256: string
  previousSha256: string
  markerSha256: string
  socket: string
  socketId: string
  embedding: VikingIndexEmbedding
}

// At most seven requests, including the two checks after regeneration.
const requestMs = 8000
const digest = /^[a-f0-9]{64}$/

function memory(node: VerifiedNode, plan: Approval) {
  const db = new Database(node.database, { readonly: true })
  try {
    const setting = db.query<{ value: string }, [string]>(
      "SELECT value FROM app_settings WHERE key=?",
    )
    const mode = memoryMode(setting.get("team_config")?.value)
    if (plan.action === "verify-managed" || plan.action === "verify-company") {
      check(mode === "managed" && node.inventory.managedMemory === node.node)
      const key = setting.get(SHARED_VIKING_ROOT_KEY_SETTING)?.value
      if (plan.action === "verify-company") {
        check(plan.scope === COMPANY_ACCOUNT_ID)
        return { account: COMPANY_ACCOUNT_ID, volume: sharedVolume, key }
      }
      check(node.inventory.projects.some((p) => p.projectId === plan.scope))
      const project = db
        .query<{ id: string; slug: string }, [string]>(
          "SELECT slug, account_id AS id FROM viking_projects WHERE id=? AND archived_at IS NULL",
        )
        .get(plan.scope)
      check(project && project.id === projectAccountId(project.slug))
      return { account: project.id, volume: sharedVolume, key }
    }
    const owner = node.inventory.desktops.find(
      (d) => d.owner === plan.scope && d.node === node.node,
    )
    check(mode === "personal" && owner?.personalMemory)
    return {
      account: vikingAccountId,
      volume: owner.personalMemory,
      key: db
        .query<{ key: string }, [string]>(
          "SELECT viking_key AS key FROM desktops WHERE user_id=?",
        )
        .get(plan.scope)?.key,
    }
  } finally {
    db.close()
  }
}

export const personalMarker = `viking://user/${vikingUserId}/memories/preferences/ob-recovery.md`
export const managedMarker = "viking://resources/ob-recovery.md"

async function reconcile(
  plan: Approval,
  account: string,
  previous: string,
  key: string,
  current: (validateTree?: boolean) => void,
) {
  const managed =
    plan.action === "verify-managed" || plan.action === "verify-company"
  const admin = `admin/accounts?name=${account}&limit=1`
  const marker = `content/read?uri=${encodeURIComponent(managed ? managedMarker : personalMarker)}`
  async function request(
    path: string,
    token: string,
    operation: "read" | "deny" | "regenerate" = "read",
  ) {
    const regenerate = operation === "regenerate"
    current(regenerate)
    // A full local verification may block the event loop for minutes.
    // Start each network timeout only once the local checks have finished.
    const signal = AbortSignal.timeout(requestMs)
    const response = await fetch(`http://localhost/api/v1/${path}`, {
      unix: plan.socket,
      redirect: "error",
      keepalive: false,
      method: regenerate ? "POST" : "GET",
      signal,
      headers: {
        "x-api-key": token,
        "content-type": "application/json",
        ...(managed && path === marker
          ? {
              "x-openviking-account": account,
              "x-openviking-user": "ob_admin",
              "x-openviking-role": "admin",
            }
          : {}),
      },
      body: regenerate ? JSON.stringify({ seed: key }) : undefined,
    })
    try {
      current()
      if (operation === "deny") {
        check(response.status === 401 || response.status === 403)
        return
      }
      check(response.status === 200)
      const value = parseOperatorJson(
        await readBoundedBytes(response, 65536, undefined, undefined, signal),
      ) as { status: string; result: unknown }
      check(value?.status === "ok")
      current()
      return value.result
    } finally {
      if (!response.bodyUsed) await response.body?.cancel()
    }
  }
  const accounts = await request(admin, key)
  check(
    Array.isArray(accounts) &&
      accounts.length === 1 &&
      accounts[0]?.account_id === account &&
      accounts[0].status === "active",
  )
  await request(admin, previous, "deny")
  async function read(token: string) {
    const content = await request(marker, token)
    check(
      typeof content === "string" &&
        content.trim() &&
        sha256(content) === plan.markerSha256,
    )
  }
  if (managed) {
    await request(marker, previous, "deny")
    await read(key)
    return
  }
  const scoped = vikingUserKey(key)
  const old = vikingUserKey(previous)
  if (plan.action === "rotate-personal") {
    // Require the old scoped user to own the expected data before the only
    // write. Never create an account, remove a user or retry a lost reply.
    await read(old)
    await request(marker, scoped, "deny")
    const result = (await request(
      `admin/accounts/${vikingAccountId}/users/${vikingUserId}/key`,
      key,
      "regenerate",
    )) as { user_key?: unknown }
    check(result?.user_key === scoped)
  }
  await request(marker, old, "deny")
  await read(scoped)
}

export async function recoverViking(args: string[], localId = machine) {
  check(args.length === 4)
  const [verify, inventory, approval, secret] = args
  const verified = operatorInput(verify)
  const input = operatorFile(approval)
  const old = operatorInput(secret)
  const previous = old.bytes.toString("utf8").replace(/\n$/, "")
  const plan = input.value as Approval
  fields(plan, [
    "action",
    "scope",
    "verifySha256",
    "previousSha256",
    "markerSha256",
    "socket",
    "socketId",
    "embedding",
  ])
  check(
    [
      "rotate-personal",
      "verify-personal",
      "verify-managed",
      "verify-company",
    ].includes(plan.action) &&
      typeof plan.socket === "string" &&
      Buffer.byteLength(plan.socket) < 108 &&
      typeof plan.scope === "string" &&
      plan.scope.length > 0 &&
      typeof plan.markerSha256 === "string" &&
      digest.test(plan.markerSha256) &&
      digest.test(previous) &&
      sha256(previous) === plan.previousSha256 &&
      createHash("sha256").update(verified.bytes).digest("hex") ===
        plan.verifySha256,
  )
  const parent = privateDirectory(dirname(plan.socket))
  const relay = canonical(plan.socket)
  await restoreNodeStorage([verify, inventory], localId, async (node) => {
    const roots = [dirname(dirname(node.database)), dirname(node.output)]
    function current(validateTree = false) {
      if (validateTree) node.verify()
      node.current(validateTree ? 3 * requestMs : 0)
      const socket = canonical(plan.socket)
      check(
        privateDirectory(dirname(plan.socket)) === parent &&
          socket.isSocket() &&
          socket.ctimeNs === relay.ctimeNs &&
          process.getuid &&
          socket.uid === BigInt(process.getuid()) &&
          identity(socket) === plan.socketId &&
          verified.current() &&
          input.current() &&
          old.current(),
      )
      for (const file of [approval, secret, plan.socket])
        check(
          canonical(file).nlink === 1n &&
            roots.every((root) => !file.startsWith(`${root}/`)),
        )
    }
    current()
    const { account, key, volume } = memory(node, plan)
    check(key && digest.test(key) && key !== previous)
    checkEmbedding(join(node.output, volume), plan.embedding)
    await reconcile(plan, account, previous, key, current)
    return current
  })
  return {
    ok: true,
    status: plan.action === "rotate-personal" ? "rotated" : "verified",
  } as const
}

if (import.meta.main) {
  try {
    console.log(JSON.stringify(await recoverViking(process.argv.slice(2))))
  } catch {
    console.log(JSON.stringify({ ok: false, status: "unavailable" }))
    process.exitCode = 2
  }
}
