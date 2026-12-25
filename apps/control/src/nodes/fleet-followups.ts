import { fields, type operatorFile } from "./operator-files"
import { unavailable } from "./protocol"
import { type Attachment, attachmentApproval } from "./uploads"

export type FleetTurn = {
  id: string
  thread: string
  providerID: string
  modelID: string
  textHash: string
  attachments?: Attachment[]
}

// A first draft binds a destination only. It cannot be registered as a prompt.
export type FleetStart =
  | FleetTurn
  | (Omit<FleetTurn, "textHash" | "attachments"> & {
      reviewFirst: true
      attachments?: never
    })

// Both initial and subsequent approvals must name every file explicitly.
// Check the inventory and manifest before reserving any turn ID.
export function validateFleetTurn(
  value: unknown,
  uploads: boolean,
): asserts value is FleetTurn {
  const withFiles = !!value && Object.hasOwn(value, "attachments")
  fields(value, [
    "id",
    "thread",
    "providerID",
    "modelID",
    "textHash",
    ...(withFiles ? ["attachments"] : []),
  ])
  const turn = value as FleetTurn
  if (
    ![turn.id, turn.thread, turn.providerID, turn.modelID, turn.textHash].every(
      (item) => typeof item === "string",
    )
  )
    throw unavailable()
  if (!withFiles) return
  const files = turn.attachments
  if (!uploads || !Array.isArray(files) || !files.length) throw unavailable()
  for (const file of files) fields(file, ["filename", "mime", "size", "sha256"])
  attachmentApproval(files)
}

export type FollowupFile = ReturnType<typeof operatorFile>
type Login = {
  tokenHash: string
  digest: string
  revision: number
  uploads?: boolean
}

// One chain per approved login. The browser sees a fresh random send key,
// never the operator's reservation IDs, text digest or login credentials.
export function fleetFollowups(
  original: FleetStart,
  login: Login,
  claim: (ids: string[]) => void,
  approve: (turn: FleetTurn) => void,
  reserved = new Set([original.id]),
) {
  let last = original.id
  let key: string = crypto.randomUUID()
  let receipt: string | undefined
  let confirmed = false
  let count = 0
  const startsWithDraft = "reviewFirst" in original
  const limit = startsWithDraft ? 9 : 8
  const awaitingFirst = () => startsWithDraft && count === 0
  const witnesses: (() => boolean)[] = []
  const current = () => witnesses.every((check) => check())
  function advance(
    turn: FleetTurn,
    check: { witness: () => boolean } | { timely: () => boolean },
  ) {
    if (reserved.has(turn.id)) throw unavailable()
    reserved.add(turn.id)
    claim([turn.id])
    if ("witness" in check) witnesses.push(check.witness)
    else if (!check.timely()) throw unavailable()
    count++
    if (!current()) throw unavailable()
    approve(turn)
    last = turn.id
    key = crypto.randomUUID()
    receipt = undefined
    confirmed = false
  }
  function canReview(sentKey: string | null, proof: string | null) {
    if (sentKey !== key || count >= limit) return false
    // Only the initial, unsendable draft key can be used without a receipt.
    return awaitingFirst() ? proof === null : !!receipt && receipt === proof
  }
  return {
    current,
    canReview,
    review(
      sentKey: string,
      proof: string | null,
      textHash: string,
      timely: () => boolean,
    ) {
      if (!canReview(sentKey, proof)) throw unavailable()
      const { thread, providerID, modelID } = original
      advance(
        {
          thread,
          providerID,
          modelID,
          id: crypto.randomUUID().replaceAll("-", ""),
          textHash,
        },
        { timely },
      )
      return key
    },
    key: () => key,
    // A 204 from the remote desktop is only half the exchange. A lost
    // response to the browser must not unlock a later operator approval.
    submitted(sentKey: string) {
      if (awaitingFirst() || sentKey !== key || receipt) throw unavailable()
      receipt = crypto.randomUUID()
      return receipt
    },
    acknowledge(value: string | null) {
      if (receipt && value === receipt) confirmed = true
    },
    // Only a trusted operator signal after a confirmed submission may
    // authorize a successor. The original login deadline never changes.
    extend(read: (previous: string) => FollowupFile | null) {
      if (!confirmed || count >= limit) return
      const file = read(last)
      if (!file) return
      const input = file.value as Record<string, unknown>
      fields(input, ["previousId", "digest", "revision", "tokenHash", "turn"])
      const turn = input.turn
      validateFleetTurn(turn, !!login.uploads)
      if (
        input.previousId !== last ||
        input.digest !== login.digest ||
        input.revision !== login.revision ||
        input.tokenHash !== login.tokenHash ||
        turn.thread !== original.thread ||
        turn.providerID !== original.providerID ||
        turn.modelID !== original.modelID ||
        !/^[a-f0-9]{32}$/.test(turn.id) ||
        !/^[a-f0-9]{64}$/.test(turn.textHash) ||
        !file.current()
      )
        throw unavailable()
      advance(turn, { witness: file.current })
    },
  }
}
