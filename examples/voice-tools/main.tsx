import { PluginProvider, useBridge, useLanguage } from "@open-bot/plugin-react"
import { App, Button, Page } from "@open-bot/plugin-ui"
import { useState } from "react"
import { createRoot } from "react-dom/client"

function VoiceTools() {
  const host = useBridge()
  const fr = useLanguage() === "fr"
  const [result, setResult] = useState("")
  const [busy, setBusy] = useState(false)
  const [mic, setMic] = useState("")
  const [audio, setAudio] = useState("")
  const [text, setText] = useState("")
  const t = (en: string, french: string) => (fr ? french : en)
  function action(
    method: string,
    label: string,
    run: () => Promise<{ status: string; handle?: string }>,
    save?: (id: string) => void,
    ending = false,
  ) {
    return (
      <Button
        disabled={(!ending && busy) || !host?.supports(method)}
        onClick={async () => {
          if (!ending) setBusy(true)
          setResult(
            t(
              "Check the dashboard for approval.",
              "Vérifiez la demande dans le tableau de bord.",
            ),
          )
          try {
            const receipt = await run()
            save?.(receipt.handle ?? "")
            setResult(
              receipt.status === "completed"
                ? t("Done.", "Terminé.")
                : t(
                    "Accepted. Follow progress in Chat.",
                    "Demande acceptée. Suivez la conversation.",
                  ),
            )
          } catch {
            if (ending) save?.("")
            setResult(
              t(
                "Declined or unavailable. Check the visible chat and speech settings.",
                "Demande refusée ou indisponible. Vérifiez la conversation et les réglages de voix.",
              ),
            )
          } finally {
            if (!ending) setBusy(false)
          }
        }}
      >
        {label}
      </Button>
    )
  }
  const speech = host?.chat
  return (
    <App>
      <Page title="Voice Tools">
        <p>
          {t(
            "Choose a conversation. You approve every request in the dashboard. Only you can send the draft.",
            "Choisissez une conversation. Vous autorisez chaque demande dans le tableau de bord. Vous seul pouvez envoyer le brouillon.",
          )}
        </p>
        {action(
          "navigation.open",
          t("Choose chat", "Choisir une conversation"),
          () =>
            host!.navigation!.open({
              destination: "chat",
              target: "beside",
              pick: true,
            }),
        )}
        <h2>{t("Draft", "Brouillon")}</h2>
        {!mic ? (
          action(
            "chat.stt.start",
            t("Dictate", "Dicter"),
            () => speech!.stt.start(),
            setMic,
          )
        ) : (
          <>
            {action(
              "chat.stt.stop",
              t("Finish dictation", "Terminer la dictée"),
              () => speech!.stt.stop(mic),
              setMic,
              true,
            )}
            {action(
              "chat.stt.cancel",
              t("Discard", "Abandonner"),
              () => speech!.stt.cancel(mic),
              setMic,
              true,
            )}
          </>
        )}
        <label>
          {t("Text to append", "Texte à ajouter")}{" "}
          <textarea
            maxLength={4000}
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
        </label>
        {text.trim() &&
          action(
            "chat.composer.insert",
            t("Review text", "Vérifier le texte"),
            () => speech!.composer.insert({ text }),
          )}
        <h2>{t("Replies", "Réponses")}</h2>
        {action(
          "chat.tts.speak",
          t("Read latest reply", "Lire la dernière réponse"),
          () => speech!.tts.speak({ target: "latestReply" }),
          setAudio,
        )}
        {action(
          "chat.tts.speak",
          t("Choose a reply", "Choisir une réponse"),
          () => speech!.tts.speak({ target: "pick" }),
          setAudio,
        )}
        {audio &&
          action(
            "chat.tts.stop",
            t("Stop playback", "Arrêter la lecture"),
            () => speech!.tts.stop(audio),
            setAudio,
            true,
          )}
        {action(
          "chat.tts.setAutoRead",
          t(
            "Read new replies for 10 minutes",
            "Lire les réponses pendant 10 minutes",
          ),
          () => speech!.tts.setAutoRead(true),
        )}
        {action(
          "chat.tts.setAutoRead",
          t("End automatic reading", "Arrêter la lecture automatique"),
          () => speech!.tts.setAutoRead(false),
          undefined,
          true,
        )}
        <output aria-live="polite">{result}</output>
      </Page>
    </App>
  )
}
createRoot(document.getElementById("root")!).render(
  <PluginProvider>
    <VoiceTools />
  </PluginProvider>,
)
