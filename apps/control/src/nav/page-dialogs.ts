import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"

export type PageBinding = { targetId: string; browserEpoch: string }
export type DialogInfo = {
  type: "alert" | "confirm" | "prompt" | "beforeunload" | "unknown"
  hasBrowserHandler: boolean | null
  observedAt: number
}
export type DialogRecord = PageBinding & {
  version: 1
  observerId: string
  observerPid: number
  state: "unknown" | "open" | "closed"
  observedAt: number
  sequence: number
  dialog?: DialogInfo
}

export function newDialogRecord(
  binding: PageBinding,
  previous?: DialogRecord | null,
): DialogRecord {
  return {
    ...binding,
    version: 1,
    observerId: crypto.randomUUID(),
    observerPid: process.pid,
    state: "unknown",
    observedAt: Date.now(),
    sequence: 0,
    ...(previous?.targetId === binding.targetId &&
    previous.browserEpoch === binding.browserEpoch &&
    previous.dialog
      ? { dialog: previous.dialog }
      : {}),
  }
}

// Projection, not a raw event log: message/defaultPrompt/userInput can contain
// arbitrary secrets. None is retained, including in closed-dialog receipts.
export function observeDialog(
  record: DialogRecord,
  raw: unknown,
  now = Date.now(),
): DialogRecord | null {
  const event = raw as {
    method?: unknown
    params?: Record<string, unknown>
  } | null
  const params = event?.params ?? {}
  if (event?.method === "Page.javascriptDialogOpening") {
    const type = String(params.type ?? "")
    return {
      ...record,
      state: "open",
      observedAt: now,
      sequence: record.sequence + 1,
      dialog: {
        type: ["alert", "confirm", "prompt", "beforeunload"].includes(type)
          ? (type as DialogInfo["type"])
          : "unknown",
        hasBrowserHandler:
          typeof params.hasBrowserHandler === "boolean"
            ? params.hasBrowserHandler
            : null,
        observedAt: now,
      },
    }
  }
  if (event?.method === "Page.javascriptDialogClosed") {
    const { dialog: _dialog, ...rest } = record
    return {
      ...rest,
      state: "closed",
      observedAt: now,
      sequence: record.sequence + 1,
    }
  }
  return null
}

function dialogPath(dir: string, targetId: string) {
  if (!/^[A-Za-z0-9_-]+$/.test(targetId))
    throw new Error("invalid dialog target")
  return join(dir, `dialog-${targetId}.json`)
}

export function writeDialogRecord(dir: string, record: DialogRecord) {
  mkdirSync(dir, { recursive: true })
  const file = dialogPath(dir, record.targetId)
  const temp = `${file}.${process.pid}.tmp`
  writeFileSync(temp, JSON.stringify(record), { mode: 0o600 })
  renameSync(temp, file)
}

export function readDialogRecord(
  dir: string,
  binding: PageBinding,
): DialogRecord | null {
  if (!binding.browserEpoch) return null
  try {
    const text = readFileSync(dialogPath(dir, binding.targetId), "utf8")
    if (text.length > 4096) return null
    const raw = JSON.parse(text)
    if (
      raw.version !== 1 ||
      raw.targetId !== binding.targetId ||
      raw.browserEpoch !== binding.browserEpoch ||
      !["open", "closed", "unknown"].includes(raw.state) ||
      !Number.isFinite(raw.observedAt) ||
      typeof raw.observerId !== "string" ||
      !Number.isSafeInteger(raw.observerPid) ||
      raw.observerPid < 1
    )
      return null
    // Re-project old/corrupted records instead of spreading arbitrary fields.
    const record: DialogRecord = {
      ...binding,
      version: 1,
      observerId: raw.observerId,
      observerPid: raw.observerPid,
      state: raw.state,
      observedAt: raw.observedAt,
      sequence: Number.isSafeInteger(raw.sequence) ? raw.sequence : 0,
    }
    if (raw.dialog) {
      record.dialog = {
        type: ["alert", "confirm", "prompt", "beforeunload"].includes(
          raw.dialog.type,
        )
          ? raw.dialog.type
          : "unknown",
        hasBrowserHandler:
          typeof raw.dialog.hasBrowserHandler === "boolean"
            ? raw.dialog.hasBrowserHandler
            : null,
        observedAt: Number.isFinite(raw.dialog.observedAt)
          ? raw.dialog.observedAt
          : raw.observedAt,
      }
    }
    try {
      process.kill(record.observerPid, 0)
    } catch {
      record.state = "unknown"
    }
    return record
  } catch {
    return null
  }
}

export function activeDialog(
  local: DialogRecord,
  remote?: DialogRecord | null,
): DialogInfo | null {
  const records = [local, remote].filter(
    (row): row is DialogRecord =>
      !!row &&
      row.targetId === local.targetId &&
      row.browserEpoch === local.browserEpoch &&
      row.state !== "unknown",
  )
  records.sort(
    (a, b) =>
      b.observedAt - a.observedAt ||
      (a.observerId === b.observerId
        ? b.sequence - a.sequence
        : Number(b.state === "open") - Number(a.state === "open")),
  )
  return records[0]?.state === "open" ? (records[0].dialog ?? null) : null
}
