// Stable guide IDs also identify saved choices and recording directories.
const names = {
  Laya: { female: "Laya", male: "Liam" },
  Ero: { female: "Elena", male: "Ero" },
  Yuri: { female: "Yuna", male: "Yuri" },
  Donny: { female: "Dani", male: "Donny" },
} as const

export type GuideChoice = {
  guide: keyof typeof names
  variant: "female" | "male"
  lang: "fr" | "en"
}

export function validGuide(value: unknown): value is GuideChoice {
  if (!value || typeof value !== "object") return false
  const { guide, variant, lang } = value as Partial<GuideChoice>
  return typeof guide === "string" && Object.hasOwn(names, guide) &&
    (variant === "female" || variant === "male") && (lang === "fr" || lang === "en")
}

export const guideVoices = {
  Laya: "ara", Liam: "leo", Elena: "eve", Ero: "rex",
  Yuna: "eve", Yuri: "leo", Dani: "ara", Donny: "rex",
} as const

export const profileFields = ["occupation", "interests", "goals", "familiarity", "style", "more"] as const
export type ProfileAnswers = Partial<Record<"name" | typeof profileFields[number], string>>

export function guideName(guide: unknown, variant: unknown) {
  const id = guide === "Ero" || guide === "Yuri" || guide === "Donny" ? guide : "Laya"
  return names[id][variant === "male" ? "male" : "female"]
}
