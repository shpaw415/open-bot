import {
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { dirname, join } from "node:path"
import { fetchBrowserEpoch, listPageTargets, screenHeld } from "./cdp"

// A cleanup reservation, never evidence of capture or permission to start it.
// protect/release take the screen command lock exclusively. Close and sweep
// keep their shared locks from admission through dispatch.
type Pair = { sourceId: string; receiverId: string }
type Reservation = Pair & { epoch: string }

function file(session: string) {
  if (!/^[\w-]{1,128}$/.test(session)) throw new Error("invalid screen id")
  return join(
    process.env.HOME || "/home/agent",
    ".open-bot/devtools",
    session,
    "share-tabs.json",
  )
}

export function isTabId(value: unknown): boolean {
  return typeof value === "string" && /^[a-f0-9]{32}$/i.test(value)
}

function read(session: string): Reservation | null {
  let raw: string
  try {
    raw = readFileSync(file(session), "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
    throw new Error("Cannot read tab protection. No cleanup is safe.")
  }
  try {
    const { epoch, sourceId, receiverId } = JSON.parse(raw)
    if (
      typeof epoch === "string" &&
      /^[a-f0-9]{8}$/i.test(epoch) &&
      isTabId(sourceId) &&
      isTabId(receiverId) &&
      sourceId !== receiverId
    )
      return { epoch, sourceId, receiverId }
  } catch {}
  throw new Error("Invalid tab protection. Inspect the screen before cleanup.")
}

async function browser(port: number) {
  const epoch = await fetchBrowserEpoch(port)
  if (!/^[a-f0-9]{8}$/i.test(epoch))
    throw new Error("Cannot verify the browser for tab protection.")
  return epoch
}

export async function protectedTabs(port: number, session?: string) {
  if (!session) return null
  const pair = read(session)
  return pair && pair.epoch === (await browser(port)) ? pair : null
}

export function shareRole(pair: Pair | null, id: string) {
  if (pair?.sourceId === id) return "source"
  if (pair?.receiverId === id) return "receiver"
  return undefined
}

export async function shareCommand(
  port: number,
  session: string | undefined,
  args: string[],
) {
  if (!session || screenHeld(session)) throw new Error("Screen unavailable.")
  const [action, sourceId = "", receiverId = ""] = args
  const status = action === "status" && args.length === 1
  const change =
    (action === "protect" || action === "release") &&
    args.length === 3 &&
    isTabId(sourceId) &&
    isTabId(receiverId) &&
    sourceId !== receiverId
  if (!status && !change)
    throw new Error(
      "Use share status, or share protect|release SOURCE_ID RECEIVER_ID with two distinct IDs from tab list.",
    )

  const previous = read(session)
  const epoch = await browser(port)
  const pair = previous?.epoch === epoch ? previous : null
  const matches =
    pair && pair.sourceId === sourceId && pair.receiverId === receiverId
  if (action === "release") {
    if (!matches)
      throw new Error(
        "Protection does not match this pair. Check share status.",
      )
    if (screenHeld(session)) throw new Error("Screen unavailable.")
    unlinkSync(file(session))
    return { protected: false, released: true }
  }
  if (status && !pair)
    return { protected: false, browserChanged: Boolean(previous) }
  if (action === "protect" && pair && !matches)
    throw new Error(
      "Another pair is protected. Check share status before changing tabs.",
    )

  const ids = (await listPageTargets(port)).map((t) => t.id)
  if ((await browser(port)) !== epoch || screenHeld(session))
    throw new Error("Browser changed during tab verification.")
  const selected = pair ?? { sourceId, receiverId }
  const sourcePresent = ids.includes(selected.sourceId)
  const receiverPresent = ids.includes(selected.receiverId)
  if (action === "protect") {
    if (!sourcePresent || !receiverPresent)
      throw new Error(
        "Both tab IDs must exist on this screen. Refresh tab list.",
      )
    const path = file(session)
    mkdirSync(dirname(path), { recursive: true })
    const temp = `${path}.${crypto.randomUUID()}`
    writeFileSync(temp, JSON.stringify({ epoch, sourceId, receiverId }), {
      mode: 0o600,
      flag: "wx",
    })
    renameSync(temp, path)
  }
  return {
    protected: true,
    sourceId: selected.sourceId,
    receiverId: selected.receiverId,
    sourcePresent,
    receiverPresent,
  }
}
