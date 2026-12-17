export type CronErrorSummary = {
  /** Plain, non-technical explanation shown directly on the automation card. */
  message: string
  /** Original technical detail tucked behind an optional disclosure, or null when already plain. */
  technical: string | null
}

type Rule = {
  match: RegExp
  fr: string
  en: string
}

const RULES: readonly Rule[] = [
  {
    match:
      /\b(?:econnreset|econnrefused|econnaborted|epipe|enotfound|eai_again|ehostunreach|enetunreach)\b|socket connection|connection (?:was )?closed|unable to connect|cannot connect|fetch failed|failed to fetch|network error|verbose:\s*true/i,
    fr: "La connexion avec l’assistant a été interrompue. Réessayez maintenant ou attendez la prochaine exécution.",
    en: "The connection to the assistant was interrupted. Try running it again or wait for the next scheduled run.",
  },
  {
    match: /\bscript timed out\b/i,
    fr: "Le script a pris trop de temps et a été arrêté. Vérifiez-le ou réessayez.",
    en: "The script took too long and was stopped. Check it or try again.",
  },
  {
    match:
      /\b(?:etimedout|timed out|timeout|aborterror|504)\b|did not become ready|aborted due to timeout/i,
    fr: "L’assistant a mis trop de temps à répondre. Réessayez dans un moment.",
    en: "The assistant took too long to respond. Try again in a moment.",
  },
  {
    match: /\b429\b|rate[\s-]?limit|too many requests|usage limit|quota/i,
    fr: "La limite d’utilisation du fournisseur IA a été atteinte. Réessayez plus tard.",
    en: "The AI provider's usage limit was reached. Try again later.",
  },
  {
    match:
      /\b(?:401|403)\b|unauthorized|forbidden|invalid api key|authentication failed|auth(?:entication)? (?:error|failed|required)/i,
    fr: "L’accès au service d’IA a été refusé. Vérifiez la connexion du fournisseur dans les réglages.",
    en: "Access to the AI service was denied. Check the provider connection in settings.",
  },
  {
    match:
      /desktop (?:record missing|unavailable)|stopped while starting|no address for|error response from daemon|no such container|cannot connect to the docker daemon|unable to start container|is not running/i,
    fr: "L’environnement de l’assistant n’était pas prêt au moment de l’exécution. Réessayez dans un instant.",
    en: "The assistant environment was not ready when this automation ran. Try again shortly.",
  },
  {
    match: /\bprompt failed \(4\d\d\)/i,
    fr: "L’assistant n’a pas pu accepter cette tâche. Vérifiez le modèle choisi et les instructions.",
    en: "The assistant could not accept this task. Check the selected model and instructions.",
  },
  {
    match:
      /\b(?:prompt failed|session create failed|result post failed|cannot verify delivery thread|cannot verify automation (?:session|turn)|session create returned no id)\b|\b(?:500|502|503)\b|bad gateway|service unavailable|internal server error/i,
    fr: "L’assistant n’était temporairement pas disponible. Réessayez ou attendez la prochaine exécution.",
    en: "The assistant was temporarily unavailable. Try again or wait for the next scheduled run.",
  },
  {
    match: /\bscript is empty\b/i,
    fr: "Aucun script n’est configuré pour cette automatisation.",
    en: "No script is configured for this automation.",
  },
  {
    match: /\bscript failed to start\b|executable file not found/i,
    fr: "Le script n’a pas pu démarrer. Vérifiez la commande configurée.",
    en: "The script could not start. Check the configured command.",
  },
  {
    match: /\bscript exited \d+\b|\bscript failed\b/i,
    fr: "Le script s’est terminé avec une erreur. Ouvrez le fil pour voir le détail.",
    en: "The script finished with an error. Open the thread to see the details.",
  },
  {
    match: /\bpersonality not found\b/i,
    fr: "La personnalité choisie pour cette automatisation n’existe plus. Modifiez l’automatisation pour en choisir une autre.",
    en: "The personality chosen for this automation no longer exists. Edit the automation to choose another one.",
  },
  {
    match: /\baccount unavailable\b/i,
    fr: "Le compte n’était pas disponible pour exécuter cette automatisation.",
    en: "The account was unavailable to run this automation.",
  },
  {
    match: /automation already running or awaiting a decision/i,
    fr: "Une exécution est déjà en cours ou attend votre réponse.",
    en: "A run is already in progress or waiting for your response.",
  },
  {
    match: /\b(?:pending|missing) approval\b/i,
    fr: "Cette automatisation attend votre approbation avant de s’exécuter.",
    en: "This automation is waiting for your approval before running.",
  },
  {
    match: /\blesson changed\b/i,
    fr: "La procédure associée a été modifiée. Vérifiez l’automatisation avant de la relancer.",
    en: "The linked procedure changed. Review the automation before running it again.",
  },
  {
    match: /^cron run failed$/i,
    fr: "L’automatisation n’a pas pu s’exécuter. Réessayez dans un moment.",
    en: "The automation could not run. Try again in a moment.",
  },
]

const TECHNICAL_JARGON =
  /\b(?:E[A-Z]{3,}|TypeError|ReferenceError|SyntaxError|RangeError|HTTP \d{3}|status \d{3}|JSON\.parse|Unexpected token|syscall|socket)\b|\b(?:Error|fetch)\s*[:(]|`[^`]+`|\n\s+at\s+/

export function describeCronError(
  raw: string,
  language: "fr" | "en" = "fr",
): CronErrorSummary {
  const cleaned = raw.trim()
  if (!cleaned) {
    return {
      message:
        language === "fr"
          ? "L’automatisation n’a pas pu s’exécuter."
          : "The automation could not run.",
      technical: null,
    }
  }
  for (const rule of RULES) {
    if (rule.match.test(cleaned)) {
      return {
        message: language === "fr" ? rule.fr : rule.en,
        technical: cleaned,
      }
    }
  }
  if (TECHNICAL_JARGON.test(cleaned)) {
    return {
      message:
        language === "fr"
          ? "Une erreur technique a empêché l’exécution. Réessayez ou ouvrez le fil pour vérifier."
          : "A technical error prevented this run. Try again or open the thread to check.",
      technical: cleaned,
    }
  }
  return { message: cleaned, technical: null }
}
