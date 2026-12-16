import { useEffect, useId, useState } from "react"
import { nextOccurrence, parsePreset, presetCron } from "./recurrence"
import "./recurrence.css"
import { cronError } from "./cron-validation"

type Props = {
  value: string
  onChange: (value: string) => void
  disabled?: boolean
  language?: "en" | "fr"
}

const labels = {
  fr: {
    frequency: "Fréquence", daily: "Tous les jours", weekdays: "Du lundi au vendredi",
    weekly: "Chaque semaine", monthly: "Chaque mois", custom: "Personnalisée (cron)",
    time: "Heure (UTC)", weekday: "Jour de la semaine (UTC)", date: "Jour du mois (UTC)",
    days: ["Dimanche", "Lundi", "Mardi", "Mercredi", "Jeudi", "Vendredi", "Samedi"],
    skip: "Les mois sans ce jour sont ignorés.", next: "Prochaine occurrence (heure locale) :",
    cron: "Expression cron (UTC)",
    help: "5 champs : minute, heure, jour du mois, mois, jour de la semaine (0 ou 7 = dimanche). Sans zéro initial.",
  },
  en: {
    frequency: "Frequency", daily: "Daily", weekdays: "Weekdays (Mon–Fri)",
    weekly: "Weekly", monthly: "Monthly", custom: "Custom (cron)",
    time: "Time (UTC)", weekday: "Day of week (UTC)", date: "Day of month (UTC)",
    days: ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"],
    skip: "Months without this date are skipped.", next: "Next occurrence (local time):",
    cron: "Cron expression (UTC)",
    help: "5 fields: minute, hour, day of month, month, day of week (0 or 7 = Sunday). No leading zeros.",
  },
}

const choices = ["daily", "weekdays", "weekly", "monthly", "custom"] as const

export function RecurrencePicker({ value, onChange, disabled, language = "fr" }: Props) {
  const text = labels[language]
  const id = useId()
  // Keep the raw editor open even if an intermediate edit matches a preset.
  const [editing, setEditing] = useState<string | null>(null)
  const parsed = parsePreset(value)
  const preset = editing === value ? null : parsed
  const error = cronError(value, language)
  const [tick, refresh] = useState(0)
  const next = preset && nextOccurrence(preset, Date.now())
  const nextMs = next?.getTime()
  useEffect(() => {
    if (nextMs === undefined) return
    // A monthly occurrence can exceed the browser's maximum timeout.
    const timer = setTimeout(() => refresh(n => n + 1), Math.min(nextMs - Date.now(), 86_400_000))
    return () => clearTimeout(timer)
  }, [nextMs, tick])

  function choose(kind: (typeof choices)[number]) {
    if (kind === "custom") return setEditing(value)
    setEditing(null)
    if (kind !== parsed?.kind)
      onChange(presetCron({ time: "09:00", weekday: 1, monthDay: 1, ...parsed, kind }))
  }

  return (
    <div className="ob-recurrence" lang={language}>
      <div className="ob-recurrence-fields">
        <label>
          {text.frequency}
          <select disabled={disabled} value={preset?.kind ?? "custom"}
            onChange={e => choose(e.target.value as (typeof choices)[number])}>
            {choices.map(kind => <option key={kind} value={kind}>{text[kind]}</option>)}
          </select>
        </label>
        {preset ? (
          <label>
            {text.time}
            <input type="time" disabled={disabled} value={preset.time}
              onChange={e => {
                const time = e.target.value
                if (time) onChange(presetCron({ ...preset, time }))
              }} />
          </label>
        ) : (
          <label>
            {text.cron}
            <input type="text" disabled={disabled} value={value} autoComplete="off" spellCheck={false}
              aria-invalid={!!error}
              aria-describedby={id} placeholder="0 9 * * 1-5"
              onChange={e => {
                setEditing(e.target.value)
                onChange(e.target.value)
              }} />
          </label>
        )}
        {preset?.kind === "weekly" && (
          <label>
            {text.weekday}
            <select disabled={disabled} value={preset.weekday}
              onChange={e => onChange(presetCron({ ...preset, weekday: Number(e.target.value) }))}>
              {[1, 2, 3, 4, 5, 6, 0].map(day => <option key={day} value={day}>{text.days[day]}</option>)}
            </select>
          </label>
        )}
      </div>
      {!preset && <small id={id} aria-live="polite">{error && <strong className="ob-teach-error">{error} </strong>}{text.help}</small>}
      {preset?.kind === "monthly" && (
        <fieldset disabled={disabled}>
          <legend>{text.date}</legend>
          <div className="ob-recurrence-days">
            {Array.from({ length: 31 }, (_, i) => i + 1).map(monthDay => (
              <label key={monthDay}>
                <input type="radio" name={id} value={monthDay} checked={preset.monthDay === monthDay}
                  onChange={() => onChange(presetCron({ ...preset, monthDay }))} />
                <span>{monthDay}</span>
              </label>
            ))}
          </div>
          {preset.monthDay > 28 && <small>{text.skip}</small>}
        </fieldset>
      )}
      {next && (
        <output aria-live="polite">
          {text.next} <time dateTime={next.toISOString()}>{next.toLocaleString(language, {
            weekday: "short", day: "numeric", month: "short", year: "numeric",
            hour: "2-digit", minute: "2-digit", timeZoneName: "short",
          })}</time>
        </output>
      )}
    </div>
  )
}
