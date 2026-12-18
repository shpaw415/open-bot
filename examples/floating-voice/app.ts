// Standalone browser module for Floating Voice (no external imports so Bun's
// HTML bundler packs it cleanly with zero dependencies).
export {}

type VoiceOffer = {
  available: boolean
  maxDurationSeconds: number
  billing: "payg" | "subscription" | string
  creditsPerMinute?: number
}

type VoiceSession = {
  stop(): void
  on(
    event: "listening" | "interrupted" | "thinking" | "speaking" | "ended",
    cb: () => void,
  ): void
  on(event: "transcript", cb: (payload: { text: string }) => void): void
}

type FloatingVoiceBridge = {
  system: { info(): Promise<unknown> }
  supports(capability: string): boolean
  modal?: {
    open(spec: { id: string; data: { lines: string[] } }): Promise<unknown>
    getData(): Promise<{ lines?: unknown } | null>
    close(): void
    submit(data: { read: boolean }): void
  }
  floating?: {
    expand(): void
    onExpand(cb: () => void): void
    onCollapse(cb: () => void): void
  }
  voice?: {
    availability(): Promise<VoiceOffer>
    start(opts: {
      personality: string
      language: string
      maxDurationSeconds: number
      instructions: string
    }): Promise<VoiceSession>
  }
  lifecycle?: {
    on(event: "resume", cb: () => void): void
  }
}

const openbot = (window as Window & { openbot?: FloatingVoiceBridge }).openbot

const $ = <E extends HTMLElement>(selector: string): E => {
  const el = document.querySelector<E>(selector)
  if (!el) throw new Error(`Missing element: ${selector}`)
  return el
}

const fr = new URLSearchParams(location.search).get("lang") === "fr"
document.documentElement.lang = fr ? "fr" : "en"
const t = (en: string, french: string): string => (fr ? french : en)
const modal = openbot?.modal
const orb = $<HTMLButtonElement>("#orb")
const live = $<HTMLButtonElement>("#live")
const status = $<HTMLOutputElement>("output")
const start = t("Play sample conversation", "Simuler une conversation")
const route = location.pathname.split("/").filter(Boolean).pop()
const wait = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms))

const lines: [string, string, string] = [
  t(
    "Welcome back! What are you working on?",
    "Bon retour ! Sur quoi travailles-tu ?",
  ),
  t(
    "I need an opening for my talk.",
    "Je cherche une introduction pour ma présentation.",
  ),
  t(
    "Start with a question. What surprised you most about your topic?",
    "Commence par une question. Qu’est-ce qui t’a le plus surpris dans ton sujet ?",
  ),
]

async function play(): Promise<void> {
  live.disabled = true
  orb.disabled = true
  try {
    orb.dataset.phase = "listen"
    status.textContent = lines[0]
    await wait(1200)
    status.textContent = lines[1]
    await wait(1000)
    orb.dataset.phase = "think"
    status.textContent = t("Thinking…", "Réflexion…")
    await wait(900)
    orb.dataset.phase = "reply"
    status.textContent = ""
    for (const word of lines[2].split(" ")) {
      status.textContent += `${word} `
      await wait(140)
    }
    delete orb.dataset.phase
    if (!modal) throw new Error("Modal bridge unavailable")
    await modal.open({ id: "transcript", data: { lines } })
    status.textContent = start
  } catch {
    status.textContent = t(
      "Transcript unavailable. Open in Open-bot.",
      "Transcription indisponible. Ouvrez dans Open-bot.",
    )
  } finally {
    orb.disabled = false
    live.disabled = false
    orb.title = status.textContent ?? ""
    orb.focus()
  }
}

let liveActive = false
async function offerLive(): Promise<void> {
  if (!openbot?.voice) return
  try {
    await openbot.system.info()
    if (!openbot.supports("voice.start")) return
    const offer = await openbot.voice.availability()
    if (!offer.available) return
    const seconds = Math.min(60, offer.maxDurationSeconds)
    const price =
      offer.billing === "payg"
        ? `${offer.creditsPerMinute ?? 0} ${t("credits/min", "crédits/min")}`
        : t("Subscription", "Abonnement")
    const label = `${t("Try live voice", "Essayer en direct")} · ${seconds} s · ${price}`
    live.textContent = label
    live.hidden = false
    live.onclick = async () => {
      liveActive = true
      live.disabled = true
      if (!document.body.classList.contains("floating")) orb.disabled = true
      status.textContent = t(
        "Review the request in Open-bot.",
        "Vérifiez la demande dans Open-bot.",
      )
      try {
        const voice = openbot.voice
        if (!voice) return
        const session = await voice.start({
          personality: "user",
          language: "auto",
          maxDurationSeconds: seconds,
          instructions: t(
            "Help me rehearse the opening of a talk. Keep your replies brief.",
            "Aide-moi à répéter l’introduction d’une présentation. Garde tes réponses brèves.",
          ),
        })
        live.disabled = false
        live.textContent = t("End live session", "Terminer l’appel")
        live.onclick = () => session.stop()
        status.textContent = t("Live", "En direct")
        session.on("listening", () => {
          orb.dataset.phase = "listen"
        })
        session.on("interrupted", () => {
          orb.dataset.phase = "listen"
        })
        session.on("thinking", () => {
          orb.dataset.phase = "think"
        })
        session.on("speaking", () => {
          orb.dataset.phase = "reply"
        })
        session.on("transcript", ({ text }) => {
          status.textContent = text
        })
        session.on("ended", () => {
          liveActive = false
          delete orb.dataset.phase
          status.textContent = start
          orb.disabled = false
          live.hidden = true
          void offerLive()
        })
      } catch {
        liveActive = false
        status.textContent = t(
          "Live voice didn’t start. Tap the orb for a sample.",
          "L’appel n’a pas démarré. Touchez la bulle pour une simulation.",
        )
        live.disabled = false
        orb.disabled = false
      }
    }
  } catch {
    // The sample works without a live provider.
  }
}

async function transcript(): Promise<void> {
  $<HTMLElement>("section").hidden = false
  $<HTMLHeadingElement>("h2").textContent = t(
    "Sample conversation",
    "Conversation fictive",
  )
  const closeBtn = $<HTMLButtonElement>("#close")
  const doneBtn = $<HTMLButtonElement>("#done")
  closeBtn.textContent = t("Close", "Fermer")
  closeBtn.onclick = () => modal?.close()
  doneBtn.textContent = t("Done", "Terminé")
  doneBtn.disabled = true
  try {
    if (!modal) throw new Error("Modal bridge unavailable")
    const data = await modal.getData()
    if (!Array.isArray(data?.lines) || data.lines.length !== 3) {
      throw new Error("Missing lines")
    }
    const article = $<HTMLElement>("article")
    data.lines.forEach((line, i) => {
      const speaker = document.createElement("strong")
      speaker.textContent = i === 1 ? t("You", "Vous") : "Floating Voice"
      const text = document.createElement("p")
      text.textContent = String(line)
      article.append(speaker, text)
    })
    doneBtn.disabled = false
    doneBtn.onclick = () => modal.submit({ read: true })
  } catch {
    status.textContent = t(
      "No conversation available.",
      "Aucune conversation disponible.",
    )
  }
}

if (route === "transcript") {
  void transcript()
} else {
  const floating = route === "floating" ? openbot?.floating : undefined
  function panel(expanded: boolean): void {
    document.body.classList.toggle("floating", !expanded)
    $<HTMLElement>("main").hidden = !expanded
    const label = expanded
      ? start
      : t("Open Floating Voice", "Ouvrir Floating Voice")
    orb.title = label
    orb.setAttribute("aria-label", label)
    orb.disabled = expanded && liveActive
    orb.onclick = expanded ? () => void play() : () => floating?.expand()
  }
  panel(!floating)
  if (floating) {
    floating.onExpand(() => panel(true))
    floating.onCollapse(() => panel(false))
  }
  $<HTMLParagraphElement>("#intro").textContent = t(
    "Tap the orb to try a simulated voice exchange. No microphone required.",
    "Touchez la bulle pour simuler un échange vocal, sans micro.",
  )
  for (const height of [8, 16, 28, 18, 34, 20, 10]) {
    const bar = document.createElement("i")
    bar.style.height = `${height}px`
    bar.style.animationDelay = `${-height / 23}s`
    orb.firstElementChild?.append(bar)
  }
  orb.hidden = false
  if (document.readyState === "complete") void offerLive()
  else window.addEventListener("load", () => void offerLive(), { once: true })
  openbot?.lifecycle?.on("resume", () => {
    if (live.hidden) void offerLive()
  })
}
