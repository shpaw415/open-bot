export type Preset = {
  kind: "daily" | "weekdays" | "weekly" | "monthly"
  time: string
  weekday: number
  monthDay: number
}

// Recognize only shapes the controls can edit without dropping a restriction.
// The control plane requires canonical decimal fields (9, not 09).
export function parsePreset(value: string): Preset | null {
  const fields = value.trim().split(/\s+/)
  const [minute, hour, dom, month, dow] = fields
  if (fields.length !== 5 || month !== "*") return null
  if (!/^[1-5]?\d$/.test(minute) || !/^(1?\d|2[0-3])$/.test(hour))
    return null
  const base = {
    time: `${hour.padStart(2, "0")}:${minute.padStart(2, "0")}`,
    weekday: 1,
    monthDay: 1,
  }
  if (dom === "*") {
    if (dow === "*") return { ...base, kind: "daily" }
    if (dow === "1-5") return { ...base, kind: "weekdays" }
    if (/^[0-7]$/.test(dow))
      return { ...base, kind: "weekly", weekday: Number(dow) % 7 }
  }
  if (dow === "*" && /^([1-9]|[12]\d|3[01])$/.test(dom))
    return { ...base, kind: "monthly", monthDay: Number(dom) }
  return null
}

export function presetCron({ kind, time, weekday, monthDay }: Preset): string {
  const [hour, minute] = time.split(":").map(Number)
  const dom = kind === "monthly" ? monthDay : "*"
  const dow = kind === "weekly" ? weekday : kind === "weekdays" ? "1-5" : "*"
  return `${minute} ${hour} ${dom} * ${dow}`
}

export function nextOccurrence(preset: Preset, after: number): Date {
  const [hour, minute] = preset.time.split(":").map(Number)
  const date = new Date(after)
  date.setUTCHours(hour, minute, 0, 0)
  // Walk UTC dates, not local days or overflowing month arithmetic. Even
  // the 31st occurs within 62 days, skipping months without that date.
  for (let i = 0; i <= 62; i++) {
    const day = date.getUTCDay()
    if (date.getTime() > after && (
      preset.kind === "daily" ||
      (preset.kind === "weekdays" && day >= 1 && day <= 5) ||
      (preset.kind === "weekly" && day === preset.weekday) ||
      (preset.kind === "monthly" && date.getUTCDate() === preset.monthDay)
    )) return date
    date.setUTCDate(date.getUTCDate() + 1)
  }
  throw new RangeError("Invalid recurrence preset")
}
