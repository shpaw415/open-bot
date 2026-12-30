import type { ChatContext } from "./chat-context"
import { Tip } from "./Tip"
import "./context-meter.css"

const labels = {
  empty: ["No context used yet", "Contexte encore vide"],
  normal: ["Context used", "Contexte utilisé"],
  warning: ["Context nearly full", "Contexte presque plein"],
  full: ["Context full", "Contexte plein"],
  automatic: ["Compacting conversation…", "Compactage de la conversation…"],
  manual: ["Compacting conversation…", "Compactage de la conversation…"],
  pending: [
    "Context compacted. Waiting for updated usage.",
    "Contexte compacté. En attente de la prochaine mesure.",
  ],
  unknown: [
    "Context usage unavailable",
    "Utilisation du contexte indisponible",
  ],
  stopped: [
    "Compaction stopped. Chat history is still available.",
    "Compactage interrompu. L’historique reste disponible.",
  ],
  failed: [
    "Compaction failed. Chat history is still available.",
    "Échec du compactage. L’historique reste disponible.",
  ],
} as const

export function ContextStatus({
  state,
  fr,
}: {
  state: ChatContext["state"]
  fr: boolean
}) {
  const visible = ["full", "automatic", "manual", "failed", "stopped"].includes(
    state,
  )
  return (
    <div role="status" className="ob-context-status" data-state={state}>
      {visible ? labels[state][fr ? 1 : 0] : null}
    </div>
  )
}

export function ContextMeter({
  value,
  fr,
}: {
  value: ChatContext
  fr: boolean
}) {
  const { state, model, budget, percent, used } = value
  const format = (n: number) => n.toLocaleString(fr ? "fr" : "en")
  const limit = budget ? " / " + format(budget.usable) : ""
  const details = [
    labels[state][fr ? 1 : 0],
    percent !== undefined && percent + "%",
    used !== undefined && format(used) + limit + (fr ? " jetons" : " tokens"),
    model,
    budget &&
      (budget.estimated
        ? fr
          ? "Estimation"
          : "Estimated"
        : fr
          ? "Mesure du modèle"
          : "Model reported"),
    budget &&
      (fr ? "Espace réservé aux réponses" : "Space reserved for replies"),
    budget?.auto === false &&
      (fr ? "Compactage automatique désactivé" : "Automatic compaction off"),
  ]
    .filter(Boolean)
    .join(" · ")
  const fill = state === "automatic" ? 100 : percent
  return (
    <Tip title={details} placement="top" triggers={["hover", "focus", "click"]}>
      <button
        type="button"
        className="ob-context-meter"
        data-state={state}
        aria-label={details}
      >
        <svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true">
          <circle
            cx="12"
            cy="12"
            r="9"
            stroke="currentColor"
            fill="none"
            strokeWidth="2.5"
            opacity={fill === undefined ? 0.7 : 0.25}
            strokeDasharray={fill === undefined ? "3 3" : undefined}
          />
          {fill !== undefined && fill > 0 && (
            <circle
              cx="12"
              cy="12"
              r="9"
              pathLength="100"
              transform="rotate(-90 12 12)"
              stroke="currentColor"
              strokeWidth="3"
              fill="none"
              strokeDasharray={fill + " 100"}
            />
          )}
          {fill === 100 && (
            <circle cx="12" cy="12" r="5.5" fill="currentColor" />
          )}
        </svg>
      </button>
    </Tip>
  )
}
