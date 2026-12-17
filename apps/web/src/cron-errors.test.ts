import { describe, expect, test } from "bun:test"
import { describeCronError } from "./cron-errors"

describe("describeCronError", () => {
  test("turns Bun ECONNRESET socket errors into plain French and preserves technical details", () => {
    const raw =
      "ECONNRESET: The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()"
    const res = describeCronError(raw)
    expect(res.message).toBe(
      "La connexion avec l’assistant a été interrompue. Réessayez maintenant ou attendez la prochaine exécution.",
    )
    expect(res.message).not.toContain("ECONNRESET")
    expect(res.message).not.toContain("fetch()")
    expect(res.technical).toBe(raw)
  })

  test("maps timeouts, rate limits, auth, desktop readiness, scripts and service errors", () => {
    expect(describeCronError("ETIMEDOUT").message).toContain("trop de temps")
    expect(describeCronError("script timed out").message).toContain(
      "Le script a pris trop de temps",
    )
    expect(describeCronError("HTTP 429 usage limit exceeded").message).toContain(
      "limite d’utilisation",
    )
    expect(describeCronError("401 Unauthorized").message).toContain(
      "accès au service d’IA a été refusé",
    )
    expect(describeCronError("desktop record missing").message).toContain(
      "environnement de l’assistant",
    )
    expect(describeCronError("prompt failed (502)").message).toContain(
      "temporairement pas disponible",
    )
    expect(describeCronError("prompt failed (400)").message).toContain(
      "pas pu accepter cette tâche",
    )
    expect(describeCronError("script exited 1").message).toContain(
      "Le script s’est terminé avec une erreur",
    )
    expect(describeCronError("personality not found").message).toContain(
      "personnalité choisie",
    )
    expect(describeCronError("cron run failed").message).toContain(
      "n’a pas pu s’exécuter",
    )
  })

  test("falls back cleanly for unknown technical jargon", () => {
    const raw = "TypeError: Cannot read properties of undefined (reading 'id')"
    const res = describeCronError(raw)
    expect(res.message).toContain("erreur technique")
    expect(res.technical).toBe(raw)
  })

  test("keeps already plain human messages as-is without redundant technical details", () => {
    expect(describeCronError("Erreur de synchronisation")).toEqual({
      message: "Erreur de synchronisation",
      technical: null,
    })
    expect(describeCronError("dépôt injoignable")).toEqual({
      message: "dépôt injoignable",
      technical: null,
    })
  })
})
