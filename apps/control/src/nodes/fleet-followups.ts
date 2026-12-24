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
  original: FleetTurn,
  login: Login,
  claim: (ids: string[]) => void,
  approve: (turn: FleetTurn) => void,
  reserved = new Set([original.id]),
) {
  let last = original.id
  let key: string = crypto.randomUUID()
  let receipt: string | undefined
  let confirmed = false
  const witnesses: (() => boolean)[] = []
  const current = () => witnesses.every((check) => check())
  return {
    current,
    key: () => key,
    // A 204 from the remote desktop is only half the exchange. A lost
    // response to the browser must not unlock a later operator approval.
    submitted(sentKey: string) {
      if (sentKey !== key || receipt) throw unavailable()
      receipt = crypto.randomUUID()
      return receipt
    },
    acknowledge(value: string | null) {
      if (receipt && value === receipt) confirmed = true
    },
    // Only a trusted operator signal after a confirmed submission may
    // authorize a successor. The original login deadline never changes.
    extend(read: (previous: string) => FollowupFile | null) {
      if (!confirmed || witnesses.length >= 8) return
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
        reserved.has(turn.id) ||
        !/^[a-f0-9]{32}$/.test(turn.id) ||
        !/^[a-f0-9]{64}$/.test(turn.textHash) ||
        !file.current()
      )
        throw unavailable()
      reserved.add(turn.id)
      claim([turn.id])
      witnesses.push(file.current)
      if (!current()) throw unavailable()
      approve(turn)
      last = turn.id
      key = crypto.randomUUID()
      receipt = undefined
      confirmed = false
    },
  }
}
