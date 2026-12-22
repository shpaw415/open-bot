import type { ManifestIssue } from "./manifest"
import type { ThemeOverrides } from "./theme"

// Manifest lists are independent. The name of each slot is also its pack key.
export const appearanceLists = {
  tokens: "tokens",
  chrome: "chromes",
  desktop: "desktops",
  chat: "chats",
  brand: "brands",
  cursor: "cursors",
  sounds: "sounds",
  tools: "tools",
} as const
export type StyleSlot = keyof typeof appearanceLists
export const styleSlots = Object.keys(appearanceLists) as StyleSlot[]
export const appearanceSlots = ["theme", ...styleSlots] as const
export type AppearanceSlot = StyleSlot | "theme"
export type AppearanceSelection = Partial<Record<AppearanceSlot, string>>
export type AppearanceState = {
  selection: AppearanceSelection
  audioEnabled: boolean
  version: string
  undoId?: string
}

export const appearanceOptions = {
  tokens: {
    radius: ["sharp", "default", "rounded", "pill"],
    density: ["compact", "comfortable", "spacious"],
    borderStyle: ["subtle", "default", "crisp"],
    shadowStyle: ["flat", "soft", "elevated"],
    motion: ["default", "snappy", "calm", "none"],
    font: ["system", "serif", "mono", "rounded"],
    weight: ["normal", "medium", "bold"],
    spacing: ["normal", "wide"],
  },
  chrome: {
    surface: ["solid", "bordered", "translucent"],
    indicator: ["pill", "bar", "underline"],
    scrollbar: ["default", "thin", "accent"],
  },
  desktop: {
    wallpaper: ["none", "dots", "grid", "aurora"],
    dock: ["flat", "floating"],
    title: ["plain", "accent"],
  },
  chat: {
    bubble: ["flat", "card", "bubble", "minimal"],
    composer: ["default", "bordered", "pill", "elevated"],
    code: ["plain", "tinted"],
    thinking: ["orb", "pulse", "dots"],
    mascot: ["none", "bot", "cat", "star"],
  },
  brand: { mark: ["bot", "star", "leaf", "planet"] },
  cursor: {
    shape: ["default", "crosshair", "ring", "diamond"],
    effect: ["none", "ripple", "sparkle", "trail"],
  },
  sounds: {
    preset: ["soft", "arcade", "bell"],
    events: ["navigation", "notifications", "both"],
  },
  tools: {
    editor: ["default", "palette"],
    terminal: ["default", "palette"],
    charts: ["default", "palette"],
  },
} as const

type Named = { id: string; name: string }
type Extras = {
  tokens: { colors?: Partial<Record<"light" | "dark", ThemeOverrides>> }
  desktop: { art?: string }
  brand: { badge?: string; art?: string }
  sounds: { volume?: number }
}
type Choice<T> = {
  [K in keyof T]?: T[K] extends readonly string[] ? T[K][number] : never
}
export type AppearanceStyles = {
  [K in StyleSlot]?: Named &
    Choice<(typeof appearanceOptions)[K]> &
    (K extends keyof Extras ? Extras[K] : unknown)
}
export type AppearancePack = Named & AppearanceSelection
export type PluginAppearance = {
  [K in StyleSlot as (typeof appearanceLists)[K]]?: Array<
    NonNullable<AppearanceStyles[K]>
  >
} & { packs?: AppearancePack[] }

const record = (x: unknown): x is Record<string, unknown> =>
  !!x && typeof x === "object" && !Array.isArray(x)
function validColors(colors: unknown) {
  return (
    record(colors) &&
    Object.keys(colors).length > 0 &&
    Object.entries(colors).every(
      ([mode, overrides]) =>
        (mode === "light" || mode === "dark") &&
        record(overrides) &&
        Object.keys(overrides).length > 0 &&
        Object.entries(overrides).every(
          ([role, value]) =>
            ["elevated", "message", "nav"].includes(role) &&
            typeof value === "string" &&
            /^#[a-f0-9]{6}$/i.test(value),
        ),
    )
  )
}
function validField(slot: StyleSlot, field: string, value: unknown) {
  if (slot === "tokens" && field === "colors") return validColors(value)
  if (slot === "sounds" && field === "volume")
    return typeof value === "number" && value >= 0 && value <= 0.5
  if (slot === "brand" && field === "badge")
    return (
      typeof value === "string" &&
      /^[\p{L}\p{N} ._-]{1,12}$/u.test(value) &&
      !!value.trim()
    )
  if ((slot === "desktop" || slot === "brand") && field === "art")
    return typeof value === "string" && /^[.apst]{64}$/.test(value)
  const choices: Record<string, readonly string[]> = appearanceOptions[slot]
  return (
    Object.hasOwn(choices, field) &&
    typeof value === "string" &&
    choices[field]?.includes(value)
  )
}

// Also used when reading an older or restored installation.
export function validateAppearance(
  value: unknown,
  themes: unknown,
): ManifestIssue[] {
  const issues: ManifestIssue[] = []
  const fail = (path: string, message: string) =>
    issues.push({ path: `dashboard.appearance${path}`, message })
  if (!record(value) || !Object.keys(value).length) {
    fail("", "Declare at least one appearance list")
    return issues
  }
  const ids = new Map<string, Set<string>>()
  ids.set(
    "theme",
    new Set(Array.isArray(themes) ? themes.map((t) => t?.id) : []),
  )
  for (const field of Object.keys(value)) {
    if (
      field !== "packs" &&
      !styleSlots.some((k) => appearanceLists[k] === field)
    )
      fail(`.${field}`, "Unknown appearance list")
  }
  for (const slot of [...styleSlots, "packs" as const]) {
    const key = slot === "packs" ? slot : appearanceLists[slot]
    const list = value[key]
    if (list === undefined) continue
    if (!Array.isArray(list) || list.length < 1 || list.length > 4) {
      fail(`.${key}`, "Expected one to four presets")
      continue
    }
    const seen = new Set<string>()
    ids.set(slot, seen)
    for (const [index, item] of list.entries()) {
      const path = `.${key}[${index}]`
      if (
        !record(item) ||
        typeof item.id !== "string" ||
        !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(item.id) ||
        seen.has(item.id)
      ) {
        fail(path, "Expected a distinct preset ID")
        continue
      }
      seen.add(item.id)
      if (
        typeof item.name !== "string" ||
        !item.name.trim() ||
        item.name.length > 48 ||
        /[\p{Cc}\p{Bidi_Control}]/u.test(item.name)
      )
        fail(`${path}.name`, "Expected a readable name up to 48 characters")
      const fields = Object.keys(item).filter((k) => k !== "id" && k !== "name")
      if (!fields.length) fail(path, "Empty preset")
      for (const k of fields) {
        const v = item[k]
        if (slot === "packs") {
          if (k === "packs" || typeof v !== "string" || !ids.get(k)?.has(v))
            fail(`${path}.${k}`, "Unknown local preset reference")
        } else if (!validField(slot, k, v))
          fail(`${path}.${k}`, "Invalid appearance value")
      }
    }
  }
  return issues
}

// A pack replaces only the choices it names. Audio consent is never part of it.
export function applyAppearancePack(
  previous: AppearanceSelection,
  provider: string,
  pack: AppearancePack,
) {
  const selection = { ...previous }
  for (const slot of appearanceSlots)
    if (pack[slot]) selection[slot] = `${provider}:${pack[slot]}`
  return selection
}
