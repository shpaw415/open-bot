import {
  actionFailure,
  PluginProvider,
  useBridge,
  useCapabilities,
  useFab,
  useFloating,
  useLanguage,
  useModal,
  useTheme,
  useThread,
} from "@open-bot/plugin-react"
import { App, Button, Page } from "@open-bot/plugin-ui"
import { useEffect, useState } from "react"
import { createRoot } from "react-dom/client"
import { Inventory } from "./Inventory"
import { features } from "./model"

function Screen() {
  const host = useBridge()
  const { status } = useCapabilities()
  const theme = useTheme()
  const language = useLanguage()
  const fr = language === "fr"
  const thread = useThread()
  const floating = useFloating()
  const modal = useModal("add")
  const fab = useFab("add")
  const [expanded, setExpanded] = useState(false)
  const [failed, setFailed] = useState(false)
  const [notice, setNotice] = useState("")
  function report(error: unknown) {
    const reason = actionFailure(error)
    if (reason === "cancelled") return
    setFailed(true)
    setNotice(
      reason === "denied"
        ? fr
          ? "Accès refusé"
          : "Access denied"
        : fr
          ? "Action indisponible"
          : "Action unavailable",
    )
  }
  const [preview, setPreview] = useState(false)
  const path = location.pathname.split("/").pop()
  useEffect(() => {
    if (!floating || path !== "floating") return
    const on = floating.onExpand(() => setExpanded(true))
    const off = floating.onCollapse(() => setExpanded(false))
    return () => {
      on()
      off()
    }
  }, [floating, path])
  useEffect(
    () =>
      host?.tours?.simulate("preview", () => {
        setPreview(true)
        return () => setPreview(false)
      }),
    [host],
  )
  const title = fr ? "Inventaire" : "Inventory"
  const close = fr ? "Fermer" : "Close"
  if (status === "pending") return <output>…</output>
  if (path === "floating" && floating && !expanded)
    return (
      <App theme={theme} language={language}>
        <Button
          style={{
            width: "100%",
            height: "100dvh",
            borderRadius: "50%",
            fontSize: "1.5rem",
          }}
          aria-label={title}
          onClick={() => void floating.expand().catch(report)}
        >
          ＋ {failed && "!"}
        </Button>
      </App>
    )
  const dialog = path === "add"
  const inline =
    preview ||
    dialog ||
    !features.modal ||
    !modal ||
    failed ||
    path === "floating"
  return (
    <App language={language} theme={theme}>
      <Page title={title}>
        {!dialog && (
          <Button
            data-ob-tour="guide"
            disabled={!host?.supports("tours.offer")}
            onClick={() => host?.tours.offer("start")}
          >
            {fr ? "Visite guidée" : "Guided tour"}
          </Button>
        )}
        {path === "chat" && (
          <p>
            {thread?.title ?? (fr ? "Aucune conversation" : "No conversation")}
          </p>
        )}
        {path === "floating" && floating && (
          <Button onClick={() => void floating.collapse().catch(report)}>
            {close}
          </Button>
        )}
        {preview && (
          <output>
            {fr ? "Exemple temporaire" : "Temporary example"} · Café × 2
          </output>
        )}
        {notice && <p role="alert">{notice}</p>}
        <Inventory
          preview={preview}
          inline={inline}
          dialog={dialog}
          onAdd={() => void modal?.open().catch(report)}
          onSave={async () => {
            if (dialog && host?.supports("modal.submit"))
              await host.modal
                ?.submit({ saved: true })
                .catch(() =>
                  setNotice(
                    fr
                      ? "Enregistré. Fermez cette fenêtre."
                      : "Saved. Close this window.",
                  ),
                )
            else if (features.modal && fab)
              await fab
                .update({ active: true })
                .catch(() =>
                  setNotice(
                    fr
                      ? "Enregistré. Bouton indisponible."
                      : "Saved. Button unavailable.",
                  ),
                )
          }}
        />
        {dialog && (
          <Button onClick={() => void host?.modal?.close().catch(report)}>
            {close}
          </Button>
        )}
      </Page>
    </App>
  )
}
createRoot(document.getElementById("root")!).render(
  <PluginProvider>
    <Screen />
  </PluginProvider>,
)
