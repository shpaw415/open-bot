import Button from "@shpaw415/mui-lite/Button"
import { useEffect, useRef, useState } from "react"
import AccessibleDialog, {
  DialogActions,
  DialogContent,
  DialogTitle,
} from "./AccessibleDialog"
import { api } from "./api"
import {
  bindLesson,
  type Demonstration,
  type Lesson,
  parameters,
} from "./teach"

type Props = {
  demo: Demonstration
  sessionId: string
  fr: boolean
  onClose: () => void
  onRun?: (text: string) => Promise<boolean>
  onRelease?: () => Promise<void>
}

export function TeachDialog({
  demo,
  sessionId,
  fr,
  onClose,
  onRun,
  onRelease,
}: Props) {
  const t = (en: string, french: string) => (fr ? french : en)
  const [source, setSource] = useState(demo.source)
  const [frames, setFrames] = useState(demo.frames)
  const [draft, setDraft] = useState<Lesson | null>(null)
  const [values, setValues] = useState<Record<string, string>>({})
  const [correction, setCorrection] = useState("")
  const [example, setExample] = useState("")
  const [result, setResult] = useState("")
  const [mode, setMode] = useState("supervised")
  const [cron, setCron] = useState("0 9 * * 1")
  const [saved, setSaved] = useState("")
  const [job, setJob] = useState("")
  const [plugin, setPlugin] = useState("")
  const [trigger, setTrigger] = useState("")
  const [busy, setBusy] = useState("")
  const [error, setError] = useState("")
  const pending = useRef<AbortController | null>(null)
  useEffect(() => () => pending.current?.abort(), [])
  const title = t("Teach Mode", "Mode apprentissage")
  const procedure = bindLesson(draft?.body ?? "", values)
  const ready =
    !!draft?.name.trim() && !!draft.description.trim() && !!procedure
  const bound = ready && !/\{\{/.test(procedure)
  const supervised = mode === "supervised"
  const lengthOK = procedure.length <= (supervised ? 2000 : 3200)
  function edit(next: Lesson) {
    setDraft(next)
    setResult("")
    setPlugin("")
    setError("")
  }
  async function run(
    label: string,
    work: (signal: AbortSignal) => Promise<void>,
  ) {
    if (pending.current) return
    const controller = new AbortController()
    pending.current = controller
    setBusy(label)
    setError("")
    try {
      await work(controller.signal)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      pending.current = null
      setBusy("")
    }
  }
  function request<T>(signal: AbortSignal, action: string, input: object) {
    return api<T>("/api/teach", {
      method: "POST",
      signal,
      body: JSON.stringify({
        sessionId,
        action,
        language: fr ? "fr" : "en",
        ...input,
      }),
    })
  }
  function generate() {
    void run(t("Drafting…", "Rédaction…"), async (signal) => {
      const next = await request<Lesson>(signal, "draft", {
        source,
        frames,
        body: draft?.body,
        correction: correction.trim(),
      })
      edit(next)
      setCorrection("")
      setValues({})
    })
  }
  function save() {
    if (!draft) return
    void run(t("Saving…", "Enregistrement…"), async (signal) => {
      const receipt = await api<{ pending?: boolean }>("/api/skills", {
        method: "PUT",
        signal,
        body: JSON.stringify({ ...draft, createOnly: true }),
      })
      setSaved(
        receipt.pending
          ? t(
              "Saved · memory sync pending",
              "Enregistré · synchronisation en attente",
            )
          : t("Skill saved", "Compétence enregistrée"),
      )
    })
  }
  function schedule() {
    if (!draft) return
    void run(t("Scheduling…", "Planification…"), async (signal) => {
      const row = await api<{ id: string }>("/api/teach/schedule", {
        method: "POST",
        signal,
        body: JSON.stringify({
          name: draft.name,
          sessionId,
          cronExpr: cron.trim(),
          mode,
          procedure,
        }),
      })
      setJob(row.id)
    })
  }
  return (
    <AccessibleDialog
      open
      aria-label={title}
      onClose={busy ? undefined : onClose}
      suspendEscape={!!busy}
    >
      <DialogTitle>{title}</DialogTitle>
      <DialogContent>
        <fieldset disabled={!!busy} className="ob-teach">
          {!draft ? (
            <>
              <label>
                {t("Review the demonstration", "Réviser la démonstration")}
                <textarea
                  rows={8}
                  maxLength={16000}
                  value={source}
                  onChange={(e) => setSource(e.target.value)}
                />
              </label>
              {frames.map((url, i) => (
                <div key={`${i}-${url.length}`}>
                  <img src={url} alt={`${t("Step", "Étape")} ${i + 1}`} />
                  <Button
                    size="small"
                    onClick={() => setFrames(frames.filter((_, n) => n !== i))}
                  >
                    {t("Remove step", "Supprimer l’étape")} {i + 1}
                  </Button>
                </div>
              ))}
              <small>
                {t(
                  "Remove private data. Drafting sends this text and the remaining images to your thread model. Images require vision support.",
                  "Retirez les données privées. Le modèle du fil recevra ce texte et les images restantes. Les images nécessitent un modèle visuel.",
                )}
              </small>
              <div className="ob-teach-row">
                <Button
                  variant="contained"
                  disabled={!source.trim()}
                  onClick={generate}
                >
                  {t("Draft workflow", "Créer une procédure")}
                </Button>
                <Button
                  onClick={() => edit({ name: "", description: "", body: "" })}
                >
                  {t("Write manually", "Rédiger manuellement")}
                </Button>
              </div>
            </>
          ) : (
            <>
              <label>
                {t("Skill name", "Nom de la compétence")}
                <input
                  readOnly={!!saved || !!job}
                  maxLength={64}
                  value={draft.name}
                  onChange={(e) => edit({ ...draft, name: e.target.value })}
                />
              </label>
              <label>
                {t("When to use it", "Quand l’utiliser")}
                <input
                  readOnly={!!saved || !!job}
                  maxLength={512}
                  value={draft.description}
                  onChange={(e) =>
                    edit({ ...draft, description: e.target.value })
                  }
                />
              </label>
              <label>
                {t(
                  "Procedure · use {{name}} for inputs",
                  "Procédure · utilisez {{nom}} pour les paramètres",
                )}
                <textarea
                  rows={7}
                  readOnly={!!saved || !!job}
                  maxLength={3200}
                  value={draft.body}
                  onChange={(e) => edit({ ...draft, body: e.target.value })}
                />
              </label>
              {!saved && !job && (
                <details>
                  <summary>
                    {t("Correct this draft", "Corriger la procédure")}
                  </summary>
                  <label>
                    {t("What should change?", "Que faut-il changer ?")}
                    <textarea
                      value={correction}
                      maxLength={2000}
                      onChange={(e) => setCorrection(e.target.value)}
                    />
                  </label>
                  <Button
                    disabled={!correction.trim() || !source.trim()}
                    onClick={generate}
                  >
                    {t(
                      "Revise using demonstration",
                      "Réviser avec la démonstration",
                    )}
                  </Button>
                </details>
              )}
              <div className="ob-teach-row">
                {saved ? (
                  <output>{saved}</output>
                ) : (
                  <Button variant="contained" disabled={!ready} onClick={save}>
                    {t(
                      "Save as new skill",
                      "Enregistrer comme nouvelle compétence",
                    )}
                  </Button>
                )}
              </div>
              <details>
                <summary>
                  {t("Export as a plugin", "Exporter comme extension")}
                </summary>
                <label>
                  {t(
                    "Trigger after installation",
                    "Déclenchement après installation",
                  )}
                  <select
                    value={trigger}
                    onChange={(e) => {
                      setTrigger(e.target.value)
                      setPlugin("")
                    }}
                  >
                    <option value="">
                      {t("Manual only", "Manuel uniquement")}
                    </option>
                    <option value="thread.created">
                      {t(
                        "Automatically on new threads",
                        "À chaque nouveau fil",
                      )}
                    </option>
                    <option value="session.idle">
                      {t(
                        "Automatically when a session goes idle",
                        "À chaque mise en veille d’une session",
                      )}
                    </option>
                  </select>
                </label>
                <Button
                  disabled={!ready}
                  onClick={() =>
                    void run(t("Converting…", "Conversion…"), async (signal) =>
                      setPlugin(
                        JSON.stringify(
                          await request(signal, "plugin", {
                            ...draft,
                            trigger,
                          }),
                          null,
                          2,
                        ),
                      ),
                    )
                  }
                >
                  {t("Convert to plugin", "Convertir en extension")}
                </Button>
                {plugin && (
                  <>
                    <small>
                      {t(
                        "Review for private details before sharing. Input values and schedules are excluded.",
                        "Vérifiez les données privées avant de partager. Valeurs et horaires exclus.",
                      )}
                    </small>
                    <pre>{plugin}</pre>
                    <a
                      download="open-bot.plugin.json"
                      href={`data:application/json;charset=utf-8,${encodeURIComponent(plugin)}`}
                    >
                      {t("Download", "Télécharger")} open-bot.plugin.json
                    </a>
                  </>
                )}
              </details>
              {parameters(draft.body).map((key) => (
                <label key={key}>
                  {key}
                  <input
                    readOnly={!!job}
                    maxLength={300}
                    value={Object.hasOwn(values, key) ? values[key] : ""}
                    onChange={(e) => {
                      setValues({ ...values, [key]: e.target.value })
                      setResult("")
                    }}
                  />
                </label>
              ))}
              <label>
                {t(
                  "Test with another example (no tools)",
                  "Tester avec un autre exemple (sans outils)",
                )}
                <textarea
                  rows={2}
                  value={example}
                  maxLength={2000}
                  onChange={(e) => {
                    setExample(e.target.value)
                    setResult("")
                  }}
                />
              </label>
              <Button
                disabled={!ready || !example.trim() || procedure.length > 3200}
                onClick={() =>
                  void run(t("Simulating…", "Simulation…"), async (signal) =>
                    setResult(
                      (
                        await request<{ result: string }>(signal, "test", {
                          ...draft,
                          body: procedure,
                          example,
                        })
                      ).result,
                    ),
                  )
                }
              >
                {t("Simulate", "Simuler")}
              </Button>
              {result && <pre>{result}</pre>}
              {job ? (
                <a href={`/automations?job=${encodeURIComponent(job)}`}>
                  {t(
                    "Scheduled · open automation",
                    "Planifiée · ouvrir l’automatisation",
                  )}
                </a>
              ) : (
                <>
                  <label>
                    {t("Run mode", "Mode d’exécution")}
                    <select
                      value={mode}
                      onChange={(e) => setMode(e.target.value)}
                    >
                      <option value="assist">
                        {t(
                          "Assist · run once in chat",
                          "Assisté · une fois dans le fil",
                        )}
                      </option>
                      <option value="supervised">
                        {t(
                          "Supervised · approve each run",
                          "Supervisé · approuver chaque exécution",
                        )}
                      </option>
                      <option value="auto">
                        {t(
                          "Autonomous · run without approval",
                          "Autonome · sans approbation",
                        )}
                      </option>
                    </select>
                  </label>
                  {mode !== "assist" && (
                    <label>
                      {t(
                        "Cron schedule (UTC) · default Mondays at 09:00",
                        "Horaire cron (UTC) · par défaut le lundi à 9 h",
                      )}
                      <input
                        value={cron}
                        onChange={(e) => setCron(e.target.value)}
                      />
                    </label>
                  )}
                  <small>
                    {!bound
                      ? t(
                          "Complete the skill and all inputs before running.",
                          "Complétez la compétence et ses paramètres.",
                        )
                      : !lengthOK
                        ? t(
                            "Shorten the procedure and inputs.",
                            "Raccourcissez la procédure et ses paramètres.",
                          )
                        : mode === "assist"
                          ? t(
                              "Release the desktop before starting a live chat run.",
                              "Rendez la main avant d’exécuter dans le fil.",
                            )
                          : t(
                              `Schedules store a separate copy with these inputs (${supervised ? 2000 : 3200} characters max). No secrets.`,
                              `La planification conserve une copie avec ces valeurs (${supervised ? 2000 : 3200} caractères max.). Aucun secret.`,
                            )}
                  </small>
                  {mode === "assist" && onRelease && (
                    <Button onClick={() => void run("…", onRelease)}>
                      {t("Release desktop", "Rendre la main")}
                    </Button>
                  )}
                  {mode === "assist" ? (
                    <Button
                      variant="contained"
                      disabled={!bound || !lengthOK || !onRun}
                      onClick={() =>
                        void run("…", async () => {
                          if (
                            await onRun?.(
                              `Guide me through this task one step at a time. Ask before acting.\n${procedure}`,
                            )
                          )
                            onClose()
                          else
                            setError(
                              t(
                                "Message not confirmed",
                                "Message non confirmé",
                              ),
                            )
                        })
                      }
                    >
                      {t("Start in chat", "Démarrer dans le fil")}
                    </Button>
                  ) : (
                    <Button
                      variant="contained"
                      disabled={!bound || !lengthOK || !cron.trim()}
                      onClick={schedule}
                    >
                      {supervised
                        ? t(
                            "Schedule with approval",
                            "Planifier avec approbation",
                          )
                        : t(
                            "Activate autonomous schedule",
                            "Activer le mode autonome",
                          )}
                    </Button>
                  )}
                </>
              )}
            </>
          )}
        </fieldset>
      </DialogContent>
      {error && (
        <div className="ob-teach-error" role="alert">
          {error}
        </div>
      )}
      <DialogActions>
        {busy ? (
          <output>{busy}</output>
        ) : draft && !saved && !job ? (
          <Button
            onClick={() => {
              setDraft(null)
              setResult("")
              setPlugin("")
              setError("")
            }}
          >
            {t("Back", "Retour")}
          </Button>
        ) : null}
        <Button disabled={!!busy} onClick={onClose}>
          {t("Close", "Fermer")}
        </Button>
      </DialogActions>
    </AccessibleDialog>
  )
}
