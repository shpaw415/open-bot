import type { DashboardControl } from "../../../packages/plugin-kit/src/tour-map"

const filler = new Set(
  `an the to in on of for with and or is are do does can could would you me my your how where what please show want up
   new nouvelle nouveau turn every each un une le la les des du de au aux dans sur pour et ou est ce que je mon ma mes vous puis peux comment`.split(
    /\s+/,
  ),
)

// Common actions help rank a subject, but aren't evidence of one on their own.
const actions = new Set(
  "open ouvrir change changer modifier set setup add ajouter create creer find trouver enable activer configure configurer check verifier view voir browse parcourir adjust ajuster increase augmenter decrease reduire install installer connect connecter".split(
    " ",
  ),
)

const synonyms = new Map([
  ["joindre", "attach"],
  ["fichier", "file"],
  ["rappel", "reminder"],
  ["hebdomadaire", "weekly"],
  ["competence", "skill"],
  ["creer", "create"],
  ["lundi", "monday"],
  ["planifier", "schedule"],
])
function stem(word: string) {
  return word.length >= 4 && word.endsWith("s") && !/(?:ss|us|is)$/.test(word)
    ? word.slice(0, -1)
    : word
}
function words(text: string) {
  return text
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word.length > 1 && !filler.has(word))
    .map((word) => {
      const base = stem(word)
      return synonyms.get(base) ?? base
    })
}

export function searchTargets<T extends DashboardControl & { id: string }>(
  rows: T[],
  query: string,
): T[] {
  const id = query.trim().toLowerCase()
  const exact = rows.find((row) => row.id === id)
  if (exact) return [exact]

  const terms = [...new Set(words(query))]
  const subjects = terms.filter((term) => !actions.has(term))
  if (!subjects.length) return []
  const phrase = terms.join(" ")
  const subjectPhrase = subjects.join(" ")
  const containsPhrase = (field: string[]) =>
    ` ${field.join(" ")} `.includes(` ${phrase} `)
  const hits: { row: T; score: number }[] = []
  for (const row of rows) {
    const purpose = words(row.purpose)
    const keywords = row.keywords?.map(words) ?? []
    const label = new Set([...purpose, ...keywords.flat(), ...words(row.id)])
    const behavior = words(row.behavior)
    const page = words(row.page.split("?")[0])
    const detail = new Set([...behavior, ...page])
    if (!subjects.every((word) => label.has(word) || detail.has(word))) continue

    // An incidental word in instructions (e.g. "once loaded") isn't a target.
    const inBehavior = terms.length > 1 && containsPhrase(behavior)
    if (!inBehavior && !subjects.some((w) => label.has(w) || page.includes(w)))
      continue

    let score = terms.filter((term) => label.has(term)).length * 4
    if (inBehavior) score += 2

    // Keep phrases inside one field. Prefer a control naming the requested
    // object ("calendar schedule") over one using it as a verb ("schedule a task").
    if (
      keywords.some((key) => {
        const joined = key.join(" ")
        return joined === phrase || joined === subjectPhrase
      })
    )
      score += 6
    if (containsPhrase(purpose)) score += 3
    if (purpose.at(-1) === terms.at(-1)) score += 1
    if (terms.includes("create") && row.id.endsWith(".new")) score += 3
    hits.push({ row, score })
  }
  return hits
    .sort((a, b) => b.score - a.score)
    .slice(0, 12)
    .map(({ row }) => row)
}
