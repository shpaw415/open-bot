// Pure stage machine for the first-run setup wizard (see docs/setup-wizard-spec.md).
// No React, no fetch: the stage order, the skip bookkeeping and the Laya
// subtitle scripts are tested here; Setup.tsx renders them.

export type SetupStage =
  | "welcome"
  | "profile"
  | "personalize"
  | "chat"
  | "voice"
  | "viking"
  | "language"
  | "mode"
  | "media"
  | "keys"
  | "finale"

export const SETUP_STAGES: SetupStage[] = [
  "welcome",
  "profile",
  "chat",
  "voice",
  "viking",
  "language",
  "mode",
  "media",
  "keys",
  "personalize",
  "finale",
]

/** Stages before the bonus cards — the three core steps plus the finale. */
export const CORE_STAGES: SetupStage[] = [
  "welcome",
  "chat",
  "voice",
  "viking",
  "finale",
]

export type SetupLang = "en" | "fr"

export const STAGE_LABELS: Record<SetupStage, Record<SetupLang, string>> = {
  welcome: { fr: "Bienvenue", en: "Welcome" },
  profile: { fr: "Préférences", en: "About you" },
  personalize: { fr: "Suggestions", en: "Suggestions" },
  chat: { fr: "Fournisseur de conversation", en: "Chat provider" },
  voice: { fr: "Voix", en: "Voice" },
  viking: { fr: "Mémoire · OpenViking", en: "Memory · OpenViking" },
  language: { fr: "Langue", en: "Language" },
  mode: { fr: "Mode d'application", en: "Application mode" },
  media: { fr: "Médias", en: "Media" },
  keys: { fr: "Clés du coffre", en: "Vault keys" },
  finale: { fr: "C'est prêt", en: "All set" },
}

export function stageIndex(stage: SetupStage): number {
  return SETUP_STAGES.indexOf(stage)
}

export function stageAt(index: number): SetupStage {
  return SETUP_STAGES[Math.max(0, Math.min(index, SETUP_STAGES.length - 1))]
}

/** A skipped stage is crossed off the dots and never blocks the flow. */
export function isSkipped(stage: SetupStage, skipped: string[]): boolean {
  return skipped.includes(stage)
}

/** Laya's welcome lines; the pre-baked audio speaks the same text. */
export const WELCOME_LINES: Record<SetupLang, string> = {
  fr: "Bonjour maître. Aujourd'hui est un grand jour. Nous allons configurer ton expérience open-bot, ensemble. Je m'appelle Laya, ton assistante pour le beau voyage qui commence. Je t'accompagne de bout en bout.",
  en: "Hello master. Today is a great day. We are going to set up your open-bot experience together. Hello, my name is Laya, and I am your assistant for the great journey ahead of us. Let us begin.",
}

/** The bundled pre-baked welcome audio (no TTS dependency at first launch). */
export function welcomeAudioPath(lang: SetupLang): string {
  return `/laya/welcome-${lang}.mp3`
}

// Phrase boundaries measured in the bundled recordings, in media seconds.
const cues = {
  fr: [0, 2.02, 3.84, 7.86, 11.91],
  en: [0, 1.07, 2.29, 5.19, 9.0],
}
export function welcomeCaption(lang: SetupLang, time: number) {
  const phrases = WELCOME_LINES[lang].split(/(?<=\.) /)
  const index = cues[lang].filter((start) => time >= start).length - 1
  return phrases[Math.max(0, index)]
}

export const FINALE_LINES: Record<SetupLang, string> = {
  fr: "Voilà. Nous sommes prêts. Cette fois, c’est toi qui choisis où commence notre aventure. Alors… qu’est-ce qu’on fait ensemble ?",
  en: "We’re ready. This time, you choose where our adventure begins. What shall we do together?",
}

export const LAYA_NAME = "Laya"
