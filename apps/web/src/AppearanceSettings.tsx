import { type CSSProperties, useMemo, useState } from "react"
import {
  type AppearanceSelection,
  type AppearanceSlot,
  type AppearanceState,
  type AppearanceStyles,
  appearanceSlots,
  applyAppearancePack,
} from "../../../packages/plugin-kit/src/appearance"
import type { ShellTheme } from "../../../packages/plugin-kit/src/shell"
import { resolveTheme } from "../../../packages/plugin-kit/src/theme"
import {
  AppearanceMark,
  AppearanceWallpaper,
  appearanceAttributes,
  ThinkingIndicator,
} from "./AppearanceStage"
import { api } from "./api"
import { appearanceCatalog } from "./appearance"
import { AppearanceContext } from "./appearance-context"
import { useDirtyFlag } from "./dirty-form"
import { shellColors } from "./plugin-theme"
import { usePlugins } from "./plugin-ui"
import "./appearance-settings.css"

const labels: Record<AppearanceSlot, [string, string]> = {
  theme: ["Color palette", "Palette de couleurs"],
  tokens: ["Typography and spacing", "Typographie et espacement"],
  chrome: ["Navigation", "Navigation"],
  desktop: ["Desktop", "Bureau"],
  chat: ["Chat", "Conversation"],
  brand: ["Workspace identity", "Identité visuelle"],
  cursor: ["Pointer effects", "Effets du pointeur"],
  sounds: ["Sound cues", "Sons de l’interface"],
  tools: ["Editor, terminal and charts", "Éditeur, terminal et graphiques"],
}

export function AppearancePreview({
  fr,
  styles,
  theme,
  mode,
}: {
  fr: boolean
  styles: AppearanceStyles
  theme?: ShellTheme
  mode: "light" | "dark"
}) {
  const { tokens: t, rejected } = resolveTheme(
    mode,
    theme?.[mode],
    styles.tokens?.colors?.[mode],
  )
  const [sent, setSent] = useState(false)
  const style = Object.fromEntries(
    Object.entries(shellColors(t)).map(([k, v]) => [`--ob-${k}`, v]),
  ) as CSSProperties
  return (
    <AppearanceContext.Provider value={{ ...styles, audioEnabled: false }}>
      <div
        className="ob-look-preview"
        {...appearanceAttributes(styles)}
        style={{ ...style, colorScheme: mode }}
      >
        <div className="ob-look-top">
          <AppearanceMark size={22} />
          <span className="ob-header-name">
            {styles.brand?.badge || "Open-bot"}
          </span>
          <strong>
            {mode === "dark"
              ? fr
                ? "Sombre"
                : "Dark"
              : fr
                ? "Clair"
                : "Light"}
          </strong>
        </div>
        <div className="desk-stage ob-look-stage">
          <AppearanceWallpaper />
          <div className="desk-window ob-look-window" data-active="true">
            <div className="desk-title ob-look-title">
              <span className="ob-nav-active ob-nav-label">
                {fr ? "Conversation" : "Chat"}
              </span>
              <span className="ob-look-status">
                ● {fr ? "En ligne" : "Online"}
              </span>
            </div>
            <div className="ob-bubble ob-bubble-user">
              <span className="ob-md">{fr ? "Bonjour !" : "Hello!"}</span>
            </div>
            <div className="ob-look-demo">
              {styles.chat?.mascot || styles.chat?.thinking ? (
                <ThinkingIndicator size={26} state="thinking" />
              ) : (
                <span>•••</span>
              )}
              <button
                type="button"
                aria-pressed={sent}
                onClick={() => setSent(!sent)}
              >
                {sent ? (fr ? "Envoyé ✓" : "Sent ✓") : fr ? "Envoyer" : "Send"}
              </button>
            </div>
          </div>
        </div>
        {rejected.length > 0 && (
          <small>
            {fr
              ? "Contraste insuffisant, teintes remplacées"
              : "Low contrast, using fallback colors"}{" "}
            ({rejected.join(", ")})
          </small>
        )}
      </div>
    </AppearanceContext.Provider>
  )
}

type Catalog = ReturnType<typeof appearanceCatalog>
export function AppearanceEditor({
  catalog,
  state,
  fr,
  save,
  busy,
}: {
  catalog: Catalog
  state: AppearanceState
  fr: boolean
  save: (body: Record<string, unknown>) => void
  busy: boolean
}) {
  const [selection, setSelection] = useState<AppearanceSelection>(
    state.selection,
  )
  const [audio, setAudio] = useState(state.audioEnabled)
  const [packKey, setPackKey] = useState("")
  const chosen = catalog.resolve(selection)
  const matchesDraft = (other: AppearanceSelection, enabled: boolean) =>
    audio === enabled &&
    appearanceSlots.every((slot) => selection[slot] === other[slot])
  const dirty = !matchesDraft(state.selection, state.audioEnabled)
  useDirtyFlag(dirty)
  const hasChoices =
    !!catalog.themes.length ||
    !!catalog.packs.length ||
    appearanceSlots.some(
      (slot) => slot !== "theme" && catalog.list(slot).length,
    )
  const findPack = (key: string) => catalog.packs.find((p) => p.key === key)
  function cancel() {
    setPackKey("")
    setSelection(state.selection)
    setAudio(state.audioEnabled)
  }
  function choosePack(key: string) {
    const item = findPack(key)
    setPackKey(key)
    if (!item) return
    const next = applyAppearancePack(selection, item.provider, item.pack)
    setSelection(next)
    if (next.sounds !== selection.sounds) setAudio(false)
  }
  function apply() {
    // The server applies a pack to the saved state. Include the full draft
    // instead when the user also edited a field the pack leaves alone.
    const item = findPack(packKey)
    if (item) {
      const saved = applyAppearancePack(
        state.selection,
        item.provider,
        item.pack,
      )
      if (
        matchesDraft(
          saved,
          state.audioEnabled && saved.sounds === state.selection.sounds,
        )
      )
        return save({ action: "apply", pack: packKey })
    }
    save({ action: "set", selection, audioEnabled: audio })
  }
  function choose(slot: AppearanceSlot, key: string) {
    const next = { ...selection }
    if (key) next[slot] = key
    else delete next[slot]
    if (slot === "sounds") setAudio(false)
    setSelection(next)
    setPackKey("")
  }
  return (
    <>
      <p>
        {hasChoices
          ? fr
            ? "Prévisualisez les deux modes. Les modifications s’appliquent à votre compte après confirmation."
            : "Preview both modes. Changes apply to your account when you save."
          : fr
            ? "Activez une extension proposant un thème ou des styles pour personnaliser votre interface."
            : "Enable a plugin with a theme or appearance presets to customize your workspace."}
      </p>
      <div className="ob-look-previews">
        {(["light", "dark"] as const).map((mode) => (
          <AppearancePreview key={mode} fr={fr} mode={mode} {...chosen} />
        ))}
      </div>
      <fieldset disabled={busy} className="ob-look-options">
        {catalog.packs.length > 0 && (
          <label className="ob-look-pack">
            {fr ? "Ensemble de styles" : "Appearance pack"}
            <select
              value={packKey}
              onChange={(e) => choosePack(e.target.value)}
            >
              <option value="">
                {fr ? "Choix individuels" : "Individual choices"}
              </option>
              {catalog.packs.map((p) => (
                <option key={p.key} value={p.key}>
                  {p.label}
                </option>
              ))}
            </select>
          </label>
        )}
        {appearanceSlots.map((slot) => {
          const choices = slot === "theme" ? catalog.themes : catalog.list(slot)
          if (!choices.length) return null
          return (
            <label key={slot}>
              {labels[slot][fr ? 1 : 0]}
              <select
                value={selection[slot] ?? ""}
                onChange={(e) => choose(slot, e.target.value)}
              >
                <option value="">{fr ? "Par défaut" : "Built-in"}</option>
                {choices.map((choice) => (
                  <option key={choice.key} value={choice.key}>
                    {choice.label}
                  </option>
                ))}
              </select>
            </label>
          )
        })}
        {selection.sounds && (
          <label className="ob-look-audio">
            <input
              type="checkbox"
              checked={audio}
              onChange={(e) => {
                setAudio(e.target.checked)
                setPackKey("")
              }}
            />
            {fr
              ? "Activer les sons du thème si les sons de notification sont autorisés"
              : "Play theme sounds when notification sounds are allowed"}
          </label>
        )}
      </fieldset>
      <div className="ob-look-actions">
        {hasChoices && (
          <button type="button" disabled={busy || !dirty} onClick={apply}>
            {fr ? "Appliquer" : "Apply"}
          </button>
        )}
        {dirty && (
          <button type="button" disabled={busy} onClick={cancel}>
            {fr ? "Annuler" : "Cancel"}
          </button>
        )}
        {state.undoId && (
          <button
            type="button"
            disabled={busy || dirty}
            onClick={() => save({ action: "undo", undoId: state.undoId })}
          >
            {fr ? "Rétablir le style précédent" : "Undo last change"}
          </button>
        )}
        {Object.keys(state.selection).length > 0 && (
          <button
            type="button"
            disabled={busy}
            onClick={() => save({ action: "reset" })}
          >
            {fr ? "Réinitialiser" : "Reset to built-in"}
          </button>
        )}
      </div>
    </>
  )
}

export function AppearanceSettings({ fr }: { fr: boolean }) {
  const { plugins, appearance, refreshChecked, status } = usePlugins()
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState("")
  const catalog = useMemo(() => appearanceCatalog(plugins), [plugins])
  async function save(change: Record<string, unknown>) {
    if (busy || !appearance) return
    setBusy(true)
    setMessage("")
    try {
      await api("/api/plugins/appearance", {
        method: "POST",
        body: JSON.stringify({ ...change, expected: appearance.version }),
      })
      setMessage(fr ? "Apparence enregistrée." : "Appearance saved.")
    } catch (error) {
      setMessage(
        error instanceof Error
          ? error.message
          : fr
            ? "Échec de l’enregistrement."
            : "Save failed.",
      )
    } finally {
      await refreshChecked().catch(() =>
        setMessage(
          fr ? "Actualisez la page." : "Refresh to load your current choices.",
        ),
      )
      setBusy(false)
    }
  }
  return (
    <section className="ob-look" data-ob-ui-protected="true" aria-busy={busy}>
      <h2>{fr ? "Apparence" : "Appearance"}</h2>
      {appearance ? (
        <AppearanceEditor
          key={appearance.version}
          state={appearance}
          catalog={catalog}
          fr={fr}
          busy={busy}
          save={save}
        />
      ) : (
        <p>
          {status === "loading"
            ? "…"
            : fr
              ? "Apparence indisponible."
              : "Appearance unavailable."}
        </p>
      )}
      <output>{message}</output>
    </section>
  )
}
