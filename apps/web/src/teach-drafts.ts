import type { Lesson } from "./teach"

export type TeachText = { source: string; lesson: Lesson | null }
export type TeachDraft = TeachText & { savedAt: number }
export const draftLifetime = 7 * 24 * 60 * 60 * 1000

function key(account: string) {
  if (!account?.trim()) throw new Error("Missing account")
  return `ob-teach-draft:v1:${account}`
}

function text(value: unknown, limit: number) {
  return (
    typeof value === "string" &&
    value.length <= limit &&
    !/data:\s*(image|audio|video)\//i.test(value)
  )
}

// Project both directions: never spread a demonstration, model response or
// stored object into a draft (or a subsequent skill request).
function project(input: TeachText): TeachText | null {
  if (!input || !text(input.source, 16000)) return null
  const { source, lesson } = input
  if (lesson === null) return source.trim() ? { source, lesson } : null
  if (!lesson) return null
  const { name, description, body } = lesson
  if (!text(name, 64) || !text(description, 512) || !text(body, 3200))
    return null
  if (![source, name, description, body].some((s) => s.trim())) return null
  return { source, lesson: { name, description, body } }
}

type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">

// null means absent; undefined means storage could not be checked.
export function readTeachDraft(
  account: string,
  store?: Store,
  now = Date.now(),
): TeachDraft | null | undefined {
  try {
    const storage = store ?? window.localStorage
    const id = key(account)
    const raw = storage.getItem(id)
    if (raw === null) return null
    let parsed: TeachDraft | null = null
    try {
      if (raw.length <= 125000) parsed = JSON.parse(raw)
    } catch {
      /* corrupt entry; remove below */
    }
    const data = parsed && project(parsed)
    if (
      parsed &&
      data &&
      Number.isSafeInteger(parsed.savedAt) &&
      parsed.savedAt <= now &&
      now - parsed.savedAt < draftLifetime
    )
      return { ...data, savedAt: parsed.savedAt }
    storage.removeItem(id)
    return null
  } catch {
    return undefined
  }
}

export function saveTeachDraft(
  account: string,
  input: TeachText,
  store?: Store,
  now = Date.now(),
) {
  try {
    const data = project(input)
    if (!data) return null
    const draft = { ...data, savedAt: now }
    const storage = store ?? window.localStorage
    const raw = JSON.stringify(draft)
    storage.setItem(key(account), raw)
    return storage.getItem(key(account)) === raw ? draft : null
  } catch {
    return null
  }
}

export function deleteTeachDraft(account: string, store?: Store) {
  try {
    const storage = store ?? window.localStorage
    storage.removeItem(key(account))
    return storage.getItem(key(account)) === null
  } catch {
    return false
  }
}
