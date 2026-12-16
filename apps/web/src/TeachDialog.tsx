import Button from "@shpaw415/mui-lite/Button"
import { useEffect, useRef, useState } from "react"
import AccessibleDialog, {
  DialogActions,
  DialogContent,
  DialogTitle,
} from "./AccessibleDialog"
import { api } from "./api"
import { cronError } from "./cron-validation"
import { useDirtyFlag } from "./dirty-form"
import { RecurrencePicker } from "./RecurrencePicker"
import {
  bindLesson,
  type Demonstration,
  type Lesson,
  parameters,
} from "./teach"
import { readTeachDraft, saveTeachDraft, type TeachDraft } from "./teach-drafts"

type Props = {
  picker?: {
    models?: { providerID: string; modelID: string }[] | null
    locked: boolean
    unavailable?: boolean
    reload: () => void
  }
  demo: Demonstration
  sessionId?: string
  account?: string
  resume?: TeachDraft
  onScheduled?: () => void
  fr: boolean
  onClose: () => void
  onRun?: (text: string) => Promise<boolean>
  onRelease?: () => Promise<void>
}

export function TeachDialog(props: Props) {
  return <TeachEditor key={props.account} {...props} />
}

function TeachEditor({
  picker,
  account,
  resume,
  onScheduled,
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
  const [draft, setDraft] = useState<Lesson | null>(resume?.lesson ?? null)
  const [review, setReview] = useState(!resume?.lesson)
  const [checkpoint, setCheckpoint] = useState(resume)
  const [storageError, setStorageError] = useState(false)
  const [discard, setDiscard] = useState(false)
  const [reviewChanged, setReviewChanged] = useState(false)
  const [values, setValues] = useState<Record<string, string>>({})
  const [correction, setCorrection] = useState("")
  const [example, setExample] = useState("")
  const [result, setResult] = useState("")
  const [mode, setMode] = useState("supervised")
  const [cron, setCron] = useState("0 9 * * 1")
  const [saved, setSaved] = useState("")
  const [savedName, setSavedName] = useState("")
  const [job, setJob] = useState("")
  const [plugin, setPlugin] = useState("")
  const [trigger, setTrigger] = useState("")
  const [busy, setBusy] = useState("")
  const [error, setError] = useState("")
  const errorBox = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!busy && error) errorBox.current?.focus()
  }, [busy, error])
  const pending = useRef<AbortController | null>(null)
  useEffect(() => () => pending.current?.abort(), [])
  const title = t("Teach Mode", "Mode apprentissage")
  const procedure = bindLesson(draft?.body ?? "", values)
  const ready =
    !!draft?.name.trim() && !!draft.description.trim() && !!procedure
  const bound = ready && !/\{\{/.test(procedure)
  const supervised = mode === "supervised"
  const lengthOK = procedure.length <= (supervised ? 2000 : 3200)
  const canAssist =
    /^ses_[\w-]{1,128}$/.test(sessionId ?? "") && !!(onRun || onRelease)
  const hasText = !!(
    source.trim() ||
    draft?.name.trim() ||
    draft?.description.trim() ||
    draft?.body.trim()
  )
  const current =
    checkpoint &&
    checkpoint.source === source &&
    checkpoint.lesson?.name === draft?.name &&
    checkpoint.lesson?.description === draft?.description &&
    checkpoint.lesson?.body === draft?.body
  const dirty =
    (!current && ((!saved && (hasText || !!checkpoint)) || reviewChanged)) ||
    (!saved && frames.length > 0) ||
    !!trigger ||
    !!correction.trim() ||
    !!example.trim() ||
    (!job &&
      (Object.values(values).some(Boolean) ||
        cron !== "0 9 * * 1" ||
        mode === "auto"))
  useDirtyFlag(dirty || !!busy)
  function keepText() {
    if (!account) return
    const previous = readTeachDraft(account)
    if (
      previous &&
      previous.savedAt !== checkpoint?.savedAt &&
      !window.confirm(
        t(
          "Replace your saved Teach draft?",
          "Remplacer votre brouillon d’apprentissage ?",
        ),
      )
    )
      return
    const next =
      previous !== undefined &&
      saveTeachDraft(account, { source, lesson: draft })
    setStorageError(!next)
    if (next) setCheckpoint(next)
  }
  function close() {
    if (pending.current) return
    if (
      dirty ||
      (current &&
        account &&
        JSON.stringify(readTeachDraft(account)) !== JSON.stringify(checkpoint))
    )
      setDiscard(true)
    else onClose()
  }
  function changeReview() {
    setReviewChanged(true)
    setResult("")
    setError("")
  }
  function moveFrame(index: number, offset: number) {
    const next = [...frames]
    const [frame] = next.splice(index, 1)
    if (!frame) return
    next.splice(index + offset, 0, frame)
    setFrames(next)
    changeReview()
  }
  function edit(next: Lesson) {
    setDraft(next)
    setReview(false)
    setSaved("")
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
  const [choice, setChoice] = useState("")
  const model = picker?.models?.find((m) => `${m.providerID}/${m.modelID}` === choice)
  const needsModel = !!picker && !model
  const created = useRef<{ id: string; choice: string } | null>(null)
  async function thread(signal: AbortSignal) {
    if (sessionId) return sessionId
    if (needsModel) throw new Error(t("Choose a native model", "Choisissez un modèle natif"))
    const key = model ? choice : ""
    if (created.current?.choice !== key) {
      const { id } = await api<{ id: string }>("/api/opencode/session", {
        method: "POST",
        signal,
        body: JSON.stringify({ title, model }),
      })
      if (!/^ses_[\w-]{1,128}$/.test(id))
        throw new Error(t("Chat unavailable", "Fil indisponible"))
      created.current = { id, choice: key }
    }
    const { id } = created.current
    // Session creation can silently discard a locked or invalid pick.
    if (model) {
      const effective = await api<{ model: typeof model }>(
        `/api/thread-model?sessionId=${id}`, { signal },
      )
      if (effective.model?.providerID !== model.providerID || effective.model.modelID !== model.modelID) {
        created.current = null
        throw new Error(t("Model not applied. Check team settings or choose another model.", "Modèle non appliqué. Vérifiez les paramètres d’équipe ou choisissez un autre modèle."))
      }
    }
    return id
  }
  async function request<T>(
    signal: AbortSignal,
    action: string,
    input: object,
  ) {
    return api<T>("/api/teach", {
      method: "POST",
      signal,
      body: JSON.stringify({
        sessionId: await thread(signal),
        action,
        language: fr ? "fr" : "en",
        ...input,
      }),
    })
  }
  function generate() {
    void run(t("Drafting…", "Rédaction…"), async (signal) => {
      const { name, description, body } = await request<Lesson>(
        signal,
        "draft",
        {
          source,
          frames,
          body: draft?.body,
          correction: correction.trim(),
        },
      )
      edit({ name: savedName || name, description, body })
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
        body: JSON.stringify({
          ...draft,
          ...(savedName
            ? { name: savedName, previousName: savedName }
            : { createOnly: true }),
        }),
      })
      setSavedName(draft.name.trim())
      setReviewChanged(false)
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
          sessionId: await thread(signal),
          cronExpr: cron.trim(),
          mode,
          procedure,
        }),
      })
      setJob(row.id)
      onScheduled?.()
    })
  }
  return (
    <AccessibleDialog
      open
      aria-label={title}
      onClose={close}
      suspendEscape={!!busy}
    >
      <DialogTitle>{title}</DialogTitle>
      <DialogContent>
        <fieldset disabled={!!busy} className="ob-teach">
          {account && (
            <>
              <small>
                {t(
                  "Save only the source text and skill template in this browser for 7 days. Resume in Automations. No screenshots, audio or test inputs. Remove secrets first.",
                  "Conservez uniquement le texte source et le modèle dans ce navigateur pendant 7 jours. Reprenez dans Automatisations. Sans captures, audio ni valeurs de test. Retirez les secrets.",
                )}
              </small>
              <div className="ob-teach-row">
                <Button disabled={!hasText} onClick={keepText}>
                  {t("Save text draft", "Enregistrer le brouillon texte")}
                </Button>
                {storageError ? (
                  <span role="alert">
                    {t(
                      "Draft not saved. Check browser storage and text.",
                      "Brouillon non enregistré. Vérifiez le stockage du navigateur et le texte.",
                    )}
                  </span>
                ) : (
                  current && (
                    <output>
                      {t("Text saved locally", "Texte enregistré localement")}
                    </output>
                  )
                )}
              </div>
            </>
          )}
          {picker && (
            <>
              <small>
                {picker.unavailable
                  ? t("Waiting for team settings…", "En attente des paramètres d’équipe…")
                  : picker.locked
                    ? t("Your team locks the CLI default. Ask an admin to choose a native chat model.", "Votre équipe impose le modèle CLI. Demandez à un administrateur de choisir un modèle natif.")
                    : t("Teach needs a native model. Your choice creates a new chat on first use and keeps your CLI default.", "L’apprentissage nécessite un modèle natif. Votre choix crée un fil à la première utilisation sans changer le modèle CLI par défaut.")}
              </small>
              {picker.models?.length ? (
                <label>
                  {t("Native chat model", "Modèle de discussion natif")}
                  <select value={model ? choice : ""} onChange={(e) => {
                    setChoice(e.target.value)
                    setResult("")
                    setError("")
                  }}>
                    <option value="">{t("Choose a model", "Choisir un modèle")}</option>
                    {picker.models.map(({ providerID, modelID }) => {
                      const ref = `${providerID}/${modelID}`
                      return <option key={ref} value={ref}>{ref}</option>
                    })}
                  </select>
                </label>
              ) : !picker.locked && !picker.unavailable && (
                picker.models === undefined ? <small>{t("Loading models…", "Chargement des modèles…")}</small> :
                <>
                  <small>{picker.models === null ? t("Models unavailable.", "Modèles indisponibles.") : t("Connect a native provider first.", "Connectez d’abord un fournisseur natif.")}</small>
                  <Button onClick={picker.reload}>{t("Wake desktop and reload models", "Réveiller le bureau et recharger les modèles")}</Button>
                </>
              )}
            </>
          )}
          {!sessionId && !picker && (
            <small>
              {t(
                "Drafting, simulation, export or scheduling creates a chat with your default model.",
                "La rédaction assistée, la simulation, l’export ou la planification crée un fil avec votre modèle par défaut.",
              )}
            </small>
          )}
          {review || !draft ? (
            <>
              <strong>
                {!sessionId
                  ? t("1 · Describe the task", "1 · Décrire la tâche")
                  : t(
                      "1 · Check text and screenshots",
                      "1 · Vérifier le texte et les captures",
                    )}
              </strong>
              {draft && (
                <small>
                  {t(
                    "Your draft is intact. Review changes only affect the next revision.",
                    "Votre brouillon est intact. Les changements serviront à la prochaine révision.",
                  )}
                </small>
              )}
              <label>
                {sessionId
                  ? t("Review the demonstration", "Réviser la démonstration")
                  : t(
                      "Steps and expected result",
                      "Étapes et résultat attendu",
                    )}
                <textarea
                  rows={8}
                  maxLength={16000}
                  value={source}
                  onChange={(e) => {
                    setSource(e.target.value)
                    changeReview()
                  }}
                />
              </label>
              {frames.map((url, i) => (
                <div className="ob-teach-row" key={`${i}-${url.length}`}>
                  <img src={url} alt={`${t("Step", "Étape")} ${i + 1}`} />
                  <Button
                    size="small"
                    disabled={i === 0}
                    onClick={() => moveFrame(i, -1)}
                  >
                    {t(`Move step ${i + 1} up`, `Monter l’étape ${i + 1}`)}
                  </Button>
                  <Button
                    size="small"
                    disabled={i === frames.length - 1}
                    onClick={() => moveFrame(i, 1)}
                  >
                    {t(`Move step ${i + 1} down`, `Descendre l’étape ${i + 1}`)}
                  </Button>
                  <Button
                    size="small"
                    onClick={() => {
                      setFrames(frames.filter((_, n) => n !== i))
                      changeReview()
                    }}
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
              {draft ? (
                <Button variant="contained" onClick={() => setReview(false)}>
                  {t("Return to draft", "Revenir au brouillon")}
                </Button>
              ) : (
                <div className="ob-teach-row">
                  <Button
                    variant="contained"
                    disabled={needsModel || !source.trim()}
                    onClick={generate}
                  >
                    {t("Draft workflow", "Créer une procédure")}
                  </Button>
                  <Button
                    onClick={() =>
                      edit({ name: "", description: "", body: "" })
                    }
                  >
                    {t("Write manually", "Rédiger manuellement")}
                  </Button>
                </div>
              )}
            </>
          ) : (
            <>
              <strong>
                {t(
                  "2 · Edit and save the skill",
                  "2 · Modifier et enregistrer la compétence",
                )}
              </strong>
              <small>
                {t(
                  "Only the template is saved. Screenshots and test inputs are excluded.",
                  "Seul le modèle est enregistré, sans les captures ni les valeurs de test.",
                )}
              </small>
              <label>
                {t("Skill name", "Nom de la compétence")}
                <input
                  readOnly={!!savedName}
                  autoComplete="off"
                  maxLength={64}
                  value={draft.name}
                  onChange={(e) => edit({ ...draft, name: e.target.value })}
                />
              </label>
              <label>
                {t("When to use it", "Quand l’utiliser")}
                <input
                  maxLength={512}
                  autoComplete="off"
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
                  maxLength={3200}
                  value={draft.body}
                  onChange={(e) => edit({ ...draft, body: e.target.value })}
                />
              </label>
              <details>
                <summary>
                  {t("Correct this draft", "Corriger la procédure")}
                </summary>
                <label>
                  {t("What should change?", "Que faut-il changer ?")}
                  <textarea
                    value={correction}
                    maxLength={2000}
                    onChange={(e) => {
                      setCorrection(e.target.value)
                      setResult("")
                    }}
                  />
                </label>
                <small>
                  {t(
                    "Revision sends the reviewed text, remaining screenshots, procedure and correction to the thread model. It replaces the draft and clears inputs.",
                    "La révision envoie le texte vérifié, les captures restantes, la procédure et la correction au modèle du fil. Elle remplace le brouillon et efface les paramètres.",
                  )}
                </small>
                <Button
                  disabled={needsModel || !correction.trim() || !source.trim()}
                  onClick={generate}
                >
                  {t(
                    "Revise using demonstration",
                    "Réviser avec la démonstration",
                  )}
                </Button>
              </details>
              <div className="ob-teach-row">
                {saved ? (
                  <output>{saved}</output>
                ) : (
                  <Button variant="contained" disabled={!ready} onClick={save}>
                    {savedName
                      ? t("Save changes", "Enregistrer les modifications")
                      : t(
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
                  disabled={needsModel || !ready}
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
              <strong>
                {t(
                  "3 · Try an example (optional)",
                  "3 · Essayer un exemple (facultatif)",
                )}
              </strong>
              <small>
                {t(
                  "Simulation sends the procedure, inputs and example to the model. Use sample data only.",
                  "La simulation envoie la procédure, les paramètres et l’exemple au modèle. Utilisez des données fictives.",
                )}
              </small>
              {parameters(draft.body).map((key) => (
                <label key={key}>
                  {key}
                  <input
                    maxLength={300}
                    autoComplete="off"
                    disabled={!!job}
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
                disabled={needsModel || !ready || !example.trim() || procedure.length > 3200}
                onClick={() =>
                  void run(t("Simulating…", "Simulation…"), async (signal) => {
                    setResult("")
                    setResult(
                      (
                        await request<{ result: string }>(signal, "test", {
                          ...draft,
                          body: procedure,
                          example,
                        })
                      ).result,
                    )
                  })
                }
              >
                {t("Simulate", "Simuler")}
              </Button>
              {result && <pre>{result}</pre>}
              <strong>
                {!canAssist
                  ? t("4 · Schedule (optional)", "4 · Planifier (facultatif)")
                  : t(
                      "4 · Run or schedule (optional)",
                      "4 · Exécuter ou planifier (facultatif)",
                    )}
              </strong>
              {job ? (
                <>
                  <small>
                    {t(
                      "Editing this skill does not update the scheduled copy.",
                      "Modifier la compétence ne change pas la copie planifiée.",
                    )}
                  </small>
                  <a
                    href={`/automations?job=${encodeURIComponent(job)}`}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    {t(
                      "Scheduled · open automation",
                      "Planifiée · ouvrir l’automatisation",
                    )}
                  </a>
                </>
              ) : (
                <>
                  <label>
                    {t("Run mode", "Mode d’exécution")}
                    <select
                      value={mode}
                      onChange={(e) => setMode(e.target.value)}
                    >
                      {canAssist && (
                        <option value="assist">
                          {t(
                            "Assist · run once in chat",
                            "Assisté · une fois dans le fil",
                          )}
                        </option>
                      )}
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
                    <RecurrencePicker
                      value={cron}
                      onChange={setCron}
                      disabled={!!busy}
                      language={fr ? "fr" : "en"}
                    />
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
                      disabled={!canAssist || !bound || !lengthOK || !onRun}
                      onClick={() =>
                        void run("…", async () => {
                          if (
                            await onRun?.(
                              `Guide me through this task one step at a time. Ask before acting.\n${procedure}`,
                            )
                          ) {
                            if (dirty) setDiscard(true)
                            else onClose()
                          } else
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
                      disabled={needsModel || !bound || !lengthOK || !!cronError(cron)}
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
        <div ref={errorBox} tabIndex={-1} className="ob-teach-error" role="alert">
          {error}
        </div>
      )}
      <DialogActions>
        {busy ? (
          <output>{busy}</output>
        ) : draft && !review ? (
          <Button
            onClick={() => {
              setReview(true)
              setError("")
            }}
          >
            {t("Back", "Retour")}
          </Button>
        ) : null}
        <Button disabled={!!busy} onClick={close}>
          {t("Close", "Fermer")}
        </Button>
      </DialogActions>
      {discard && (
        <AccessibleDialog
          open
          aria-label={t("Discard changes?", "Abandonner les modifications ?")}
          onClose={() => setDiscard(false)}
        >
          <DialogTitle>
            {t("Discard changes?", "Abandonner les modifications ?")}
          </DialogTitle>
          <DialogContent>
            {t(
              "Closing clears screenshots and unsaved changes. Saved drafts, skills and schedules remain.",
              "Fermer efface les captures et les modifications non enregistrées. Les brouillons, compétences et horaires enregistrés restent disponibles.",
            )}
          </DialogContent>
          <DialogActions>
            <Button onClick={() => setDiscard(false)}>
              {t("Keep editing", "Continuer à modifier")}
            </Button>
            <Button onClick={onClose}>{t("Discard", "Abandonner")}</Button>
          </DialogActions>
        </AccessibleDialog>
      )}
    </AccessibleDialog>
  )
}
