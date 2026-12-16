import Button from "@shpaw415/mui-lite/Button"
import { useEffect, useState } from "react"
import { api, type Me } from "./api"
import { useTeamMode } from "./team"
import { TeachDialog } from "./TeachDialog"
import {
  deleteTeachDraft,
  draftLifetime,
  readTeachDraft,
  type TeachDraft,
} from "./teach-drafts"

type Props = { me: Me; onScheduled: () => void }

const cli = new Set(["claude-code", "muse-code", "antigravity", "codex"])
type Model = { providerID: string; modelID: string }

function useTeachModels(enabled: boolean, role: Me["role"]) {
  const team = useTeamMode()
  const [models, setModels] = useState<Model[] | null>()
  const [attempt, retry] = useState(0)
  const locked = team.mode === "team" && team.lockModelPicker && role !== "admin"
  const allowed = enabled && !team.unavailable && !locked
  useEffect(() => {
    if (!allowed) {
      setModels(undefined)
      retry(0)
      return
    }
    const controller = new AbortController()
    const { signal } = controller
    setModels(undefined)
    void api<{ models: Model[]; connected: string[] }>(
      attempt ? "/api/models" : "/api/models?passive=1",
      { signal },
    ).then(({ models, connected }) => {
      if (signal.aborted) return
      setModels(models.flatMap(({ providerID, modelID }) =>
        providerID && modelID && !cli.has(providerID) && connected.includes(providerID)
          ? [{ providerID, modelID }] : [],
      ))
    }).catch(() => {
      if (!signal.aborted) setModels(null)
    })
    return () => controller.abort()
  }, [allowed, attempt])
  if (!enabled) return undefined
  return {
    models: allowed ? models : undefined,
    locked: locked && !team.unavailable,
    unavailable: team.unavailable,
    reload: () => retry(attempt + 1),
  }
}

export function TeachLauncher({ me, onScheduled }: Props) {
  return <AccountLauncher key={me.id} me={me} onScheduled={onScheduled} />
}

function AccountLauncher({ me, onScheduled }: Props) {
  const fr = me.language === "fr"
  const t = (en: string, french: string) => (fr ? french : en)
  const [editor, setEditor] = useState<"new" | TeachDraft | null>(null)
  const picker = useTeachModels(!!editor && cli.has(me.model?.providerID ?? ""), me.role)
  const [saved, setSaved] = useState<TeachDraft | null | undefined>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    if (editor) return
    const refresh = () => setSaved(readTeachDraft(me.id))
    refresh()
    window.addEventListener("storage", refresh)
    window.addEventListener("focus", refresh)
    return () => {
      window.removeEventListener("storage", refresh)
      window.removeEventListener("focus", refresh)
    }
  }, [me.id, editor])
  useEffect(() => {
    if (!saved) return
    const timer = window.setTimeout(
      () => setSaved(readTeachDraft(me.id)),
      saved.savedAt + draftLifetime - Date.now(),
    )
    return () => window.clearTimeout(timer)
  }, [me.id, saved])
  function resume() {
    const latest = readTeachDraft(me.id)
    setSaved(latest)
    if (latest) setEditor(latest)
  }
  function remove() {
    if (
      !window.confirm(
        t(
          "Delete the saved text draft from this browser?",
          "Supprimer le brouillon texte de ce navigateur ?",
        ),
      )
    )
      return
    const latest = readTeachDraft(me.id)
    if (latest?.savedAt !== saved?.savedAt || !deleteTeachDraft(me.id)) {
      setFailed(true)
      return
    }
    setFailed(false)
    setSaved(null)
  }
  return (
    <section
      aria-label={t("Teach Mode", "Mode apprentissage")}
      style={{ minWidth: 0, overflowWrap: "anywhere" }}
    >
      <div className="ob-teach-row">
        <Button variant="outlined" onClick={() => setEditor("new")}>
          {t("Teach with text", "Enseigner par écrit")}
        </Button>
        {saved && (
          <>
            <Button onClick={resume}>
              {t("Resume draft", "Reprendre le brouillon")}
            </Button>
            <Button onClick={remove}>
              {t("Delete draft", "Supprimer le brouillon")}
            </Button>
            <small>
              {t("Expires", "Expire le")}{" "}
              {new Date(saved.savedAt + draftLifetime).toLocaleString(
                fr ? "fr" : "en",
              )}
            </small>
          </>
        )}
      </div>
      {saved === undefined && (
        <small role="alert">
          {t(
            "Browser storage unavailable. You can still teach.",
            "Stockage du navigateur indisponible. Vous pouvez toujours enseigner.",
          )}
        </small>
      )}
      {failed && (
        <small role="alert">
          {t(
            "Could not delete the draft. Check storage and try again.",
            "Suppression impossible. Vérifiez le stockage et réessayez.",
          )}
        </small>
      )}
      <details>
        <summary style={{ cursor: "pointer" }}>
          {t(
            "How to demonstrate on the desktop",
            "Comment faire une démonstration sur le bureau",
          )}
        </summary>
        <p>
          {t(
            "Open a chat, open its desktop, take control and select Teach. Capture each step, add notes and review before drafting.",
            "Ouvrez un fil et son bureau, prenez le contrôle et sélectionnez Enseigner. Capturez les étapes, ajoutez des notes et vérifiez le tout avant la rédaction.",
          )}
        </p>
      </details>
      {editor && (
        <TeachDialog
          picker={picker}
          account={me.id}
          fr={fr}
          demo={{ source: editor === "new" ? "" : editor.source, frames: [] }}
          resume={editor === "new" ? undefined : editor}
          onClose={() => setEditor(null)}
          onScheduled={onScheduled}
        />
      )}
    </section>
  )
}
