// Numeric UTC grammar accepted by apps/control/src/cron.ts (including Sunday 7).
const bounds = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]] as const

export function cronError(value: string, language: "en" | "fr" = "fr") {
  const fields = value.trim().split(/\s+/)
  const fr = language === "fr"
  if (fields.length !== bounds.length)
    return fr ? "Saisissez les 5 champs cron." : "Enter all 5 cron fields."
  for (const [index, [min, max]] of bounds.entries()) {
    const valid = fields[index]?.split(",").every(item => {
      const match = /^(?:\*|(0|[1-9]\d?)(?:-(0|[1-9]\d?))?)?(?:\/([1-9]\d*))?$/.exec(item)
      if (!item || !match) return false
      const [, start, end, step] = match
      if (step && String(Number(step)) !== step) return false
      return !start || (Number(start) >= min && Number(end ?? start) <= max && Number(start) <= Number(end ?? start))
    })
    if (!valid) {
      const field = (fr ? ["Minutes", "Heures", "Jour du mois", "Mois", "Jour de la semaine"]
        : ["Minutes", "Hours", "Day of month", "Month", "Day of week"])[index]
      return fr ? `${field} : vérifiez la syntaxe et les valeurs (${min}–${max}).`
        : `${field}: check syntax and range (${min}–${max}).`
    }
  }
  return ""
}
