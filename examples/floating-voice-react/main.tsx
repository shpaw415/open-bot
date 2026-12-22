import type { VoiceSession } from "@open-bot/plugin-kit/sdk"
import {
  PluginProvider,
  useBridge,
  useFloating,
  useLanguage,
  useModal,
  useTheme,
  useWindowState,
} from "@open-bot/plugin-react"
import { App, Button, ModalContent, Page } from "@open-bot/plugin-ui"
import { useEffect, useRef, useState } from "react"
import { createRoot } from "react-dom/client"
import "./style.css"

const route = location.pathname.split("/").pop()
function Transcript({
  lines,
  close,
  submit,
}: {
  lines: string[]
  close: () => void
  submit: () => void
}) {
  const fr = useLanguage() === "fr"
  return (
    <ModalContent>
      <h2>{fr ? "Conversation fictive" : "Sample conversation"}</h2>
      {lines.map((line, i) => (
        <p key={["opening", "question", "answer"][i]}>
          <b>{i === 1 ? (fr ? "Vous" : "You") : "Floating Voice"}</b> {line}
        </p>
      ))}
      <Button onClick={close}>{fr ? "Fermer" : "Close"}</Button>
      <Button onClick={submit} disabled={!lines.length}>
        {fr ? "Terminé" : "Done"}
      </Button>
    </ModalContent>
  )
}

function Voice() {
  const host = useBridge()
  const language = useLanguage()
  const fr = language === "fr"
  const theme = useTheme()
  const floating = useFloating()
  const modal = useModal("transcript")
  const visible = useWindowState()?.visible !== false
  const [expanded, expand] = useState(route !== "floating")
  const [sample, setSample] = useState<string[]>([])
  const [phase, setPhase] = useState("")
  const [message, setMessage] = useState("")
  const [offer, setOffer] = useState<{ label: string; seconds: number }>()
  const session = useRef<VoiceSession | null>(null)
  const generation = useRef(0)
  const unavailable = fr ? "Action indisponible" : "Action unavailable"
  const playLabel = fr ? "Simuler une conversation" : "Play sample conversation"
  function stop() {
    generation.current++
    session.current?.stop()
    session.current = null
    setPhase("")
    setMessage("")
  }
  useEffect(() => {
    if (!floating) return
    const on = floating.onExpand(() => expand(true))
    const off = floating.onCollapse(() => {
      expand(false)
      stop()
    })
    const visibility = floating.onVisibilityChange((shown) => {
      if (!shown) stop()
    })
    return () => {
      on()
      off()
      visibility()
    }
  }, [floating])
  useEffect(() => {
    if (!host || !visible) return
    let active = true
    if (route === "transcript" && host.supports("modal.getData")) {
      void host.modal?.getData().then(
        (data) => {
          if (!active) return
          const lines = (data as { lines?: unknown })?.lines
          if (
            Array.isArray(lines) &&
            lines.length === 3 &&
            lines.every((line) => typeof line === "string")
          )
            setSample(lines)
          else setMessage(unavailable)
        },
        () => {
          if (active) setMessage(unavailable)
        },
      )
    } else if (
      host.supports("voice.start") &&
      host.supports("voice.availability")
    ) {
      void host.voice
        ?.availability()
        .then((info) => {
          if (!active || !info.available) return
          const seconds = Math.min(info.maxDurationSeconds, 60)
          const price =
            info.billing === "payg"
              ? info.creditsPerMinute +
                " " +
                (fr ? "crédits/min" : "credits/min")
              : fr
                ? "Abonnement"
                : "Subscription"
          setOffer({
            seconds,
            label:
              (fr ? "Essayer en direct" : "Try live voice") +
              " · " +
              seconds +
              " s · " +
              price,
          })
        })
        .catch(() => {})
    }
    window.addEventListener("pagehide", stop)
    return () => {
      active = false
      stop()
      setOffer(undefined)
      window.removeEventListener("pagehide", stop)
    }
  }, [host, visible, fr])
  async function play() {
    if (phase) return
    const request = ++generation.current
    const lines = fr
      ? [
          "Bon retour ! Sur quoi travailles-tu ?",
          "Je prépare mon exposé.",
          "Commence par une question.",
        ]
      : [
          "Welcome back! What are you working on?",
          "I need an opening for my talk.",
          "Start with a question.",
        ]
    for (const [i, line] of lines.entries()) {
      setPhase(["listen", "think", "reply"][i]!)
      setMessage(line)
      await new Promise((resolve) => setTimeout(resolve, 1100))
      if (request !== generation.current) return
    }
    setPhase("")
    setMessage("")
    if (!modal) {
      setSample(lines)
      return
    }
    try {
      await modal.open({ lines })
    } catch {
      if (request === generation.current) setSample(lines)
    }
  }
  async function live() {
    if (phase || !offer || !host?.voice || !visible) return
    const request = ++generation.current
    setPhase("starting")
    setMessage(
      fr
        ? "Vérifiez la demande dans Open-bot."
        : "Review the request in Open-bot.",
    )
    try {
      const call = await host.voice.start({
        personality: "user",
        language: "auto",
        maxDurationSeconds: offer.seconds,
        instructions: fr
          ? "Aide-moi à répéter mon exposé."
          : "Help me rehearse a short talk.",
      })
      if (request !== generation.current) {
        call.stop()
        return
      }
      session.current = call
      setPhase("listening")
      setMessage("")
      for (const event of [
        "listening",
        "thinking",
        "speaking",
        "interrupted",
      ] as const)
        call.on(event, () => {
          if (request === generation.current) setPhase(event)
        })
      call.on("transcript", ({ text }) => {
        if (request === generation.current) setMessage(text)
      })
      for (const event of ["ended", "error"] as const)
        call.on(event, () => {
          if (request !== generation.current) return
          session.current = null
          stop()
          if (event === "error") setMessage(unavailable)
        })
    } catch {
      if (request === generation.current) {
        setMessage(unavailable)
        setPhase("")
      }
    }
  }
  const dialog = route === "transcript"
  const close = (submit: boolean) => {
    if (!dialog) {
      setSample([])
      return
    }
    if (!host?.modal) return
    void (
      submit ? host.modal.submit({ read: true }) : host.modal.close()
    ).catch(() => setMessage(unavailable))
  }
  const open = fr ? "Ouvrir" : "Open"
  return (
    <App language={language} theme={theme}>
      {!expanded ? (
        <Button
          className="orb"
          aria-label={open}
          disabled={!floating}
          onClick={() =>
            void floating?.expand().catch(() => setMessage(unavailable))
          }
        >
          ♪
        </Button>
      ) : (
        <Page title="Floating Voice">
          {dialog || sample.length ? (
            <Transcript
              lines={sample}
              close={() => close(false)}
              submit={() => close(true)}
            />
          ) : (
            <>
              <Button
                className="orb"
                data-ob-tour="play"
                aria-label={playLabel}
                disabled={!!phase}
                onClick={() => void play()}
              >
                ♪
              </Button>
              <span>{playLabel}</span>
              {offer && (
                <Button disabled={!!phase} onClick={() => void live()}>
                  {offer.label}
                </Button>
              )}
              {phase && (
                <Button onClick={stop}>{fr ? "Arrêter" : "Stop"}</Button>
              )}
              {floating && (
                <Button
                  onClick={() =>
                    void floating
                      .collapse()
                      .catch(() => setMessage(unavailable))
                  }
                >
                  {fr ? "Réduire" : "Collapse"}
                </Button>
              )}
              {host?.supports("tours.offer") && (
                <Button onClick={() => host.tours.offer("voice")}>
                  {fr ? "Visite guidée" : "Guided tour"}
                </Button>
              )}
            </>
          )}
          <output>{message}</output>
        </Page>
      )}
    </App>
  )
}
createRoot(document.getElementById("root")!).render(
  <PluginProvider>
    <Voice />
  </PluginProvider>,
)
