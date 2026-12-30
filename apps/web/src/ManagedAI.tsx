import Button from "@shpaw415/mui-lite/Button"
import Paper from "@shpaw415/mui-lite/Paper"
import { useEffect, useRef, useState } from "react"
import { CueLine } from "./narration"
import TextField from "./TextField"

type Status = {
  team: boolean
  editable: boolean
  origin: string
  connected: boolean
  suite?: boolean
  features?: string[]
  meshy?: string[]
  credits?: number
  plan?: string
  autoAvailable?: boolean
  chat?: { id: string }[]
  unavailable?: boolean
  provider?: Provider
  providers?: { id: Exclude<Provider, "all">; plus: boolean; available: boolean; models: string[] }[]
}

type Provider = "all" | "workers-ai" | "openai" | "openrouter" | "google" | "anthropic" | `custom-${string}`

function ProviderPicker({ fr, state, busy, choose }: { fr: boolean; state: Status; busy: boolean; choose: (provider: Provider) => void }) {
  const providers = state.providers ?? []
  const names: Partial<Record<Provider, string>> = {
    all: fr ? "Tous les fournisseurs" : "All providers",
    "workers-ai": "Cloudflare Workers AI",
    openai: "OpenAI", google: "Google", anthropic: "Anthropic",
    openrouter: "OpenRouter",
  }
  const current = providers.find(p => p.id === state.provider)
  return <fieldset disabled={busy} style={{ display: "grid", gap: 6, border: 0, padding: 0, margin: 0 }}>
    <legend style={{ fontWeight: 600, marginBottom: 4 }}>{fr ? "Fournisseur de modèles" : "Model provider"}</legend>
    {(["all", ...providers.map(p => p.id)] as Provider[]).map(id => {
      const info = providers.find(p => p.id === id)
      const locked = !!info && !info.available && id !== state.provider
      const count = info ? info.models.length : state.chat?.length ?? 0
      return <label key={id} style={{ display: "flex", gap: 8, alignItems: "center", opacity: locked ? 0.6 : 1 }}>
        <input type="radio" name="managed-provider" value={id} checked={state.provider === id} disabled={locked}
          onChange={() => choose(id)} />
        <span>{names[id] ?? id} · {count} {fr ? (count === 1 ? "modèle" : "modèles") : (count === 1 ? "model" : "models")}
          {info?.plus && state.plan !== "plus" && !info.available ? ` · ${fr ? "Plus requis" : "Plus required"}` : ""}</span>
      </label>
    })}
    <small>{state.provider !== "all" && !current?.available ? (fr ? "Fournisseur indisponible. Choisissez-en un autre." : "Provider unavailable. Pick another one.") :
      (fr ? "Limite les modèles proposés dans le clavardage. Auto utilise toujours les modèles standards Workers AI." : "Limits the models offered in chat. Auto always uses standard Workers AI models.")}</small>
  </fieldset>
}

type Plan = "setup-payg" | "setup-subscription" | "existing"

function GuidedPair({ fr, suite, team, complete }: { suite: boolean; fr: boolean; team: boolean; complete: (status: Status) => void }) {
  const [link, setLink] = useState<{ url: string; code: string; expires: number }>()
  const [phase, setPhase] = useState<"choose" | "opening" | "waiting" | "retry" | "expired">("choose")
  const finish = useRef(complete)
  useEffect(() => { finish.current = complete }, [complete])
  async function start(plan: Plan) {
    setPhase("opening")
    const tab = window.open("about:blank", "_blank")
    if (tab) tab.opener = null
    try {
      const response = await fetch("/api/managed-ai", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "pair", team }), signal: AbortSignal.timeout(12000),
      })
      if (!response.ok) throw Error()
      const { url, code } = await response.json()
      const href = `${url}&setup=${plan}`
      setLink({ url: href, code, expires: Date.now() + 600000 })
      setPhase("waiting")
      tab?.location.replace(href)
    } catch {
      tab?.close()
      setPhase("retry")
    }
  }
  useEffect(() => {
    if (!link) return
    let stopped = false
    let checking = false
    let timer: number
    async function check() {
      if (stopped || checking || !link) return
      window.clearTimeout(timer)
      if (Date.now() >= link.expires) {
        setLink(undefined)
        setPhase("expired")
        return
      }
      checking = true
      try {
        const response = await fetch("/api/managed-ai", {
          method: "PUT", headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "claim", team, suite, code: link.code }), signal: AbortSignal.timeout(15000),
        })
        const result = await response.json()
        if (stopped) return
        if (response.ok && result.connected) {
          stopped = true
          finish.current(result)
          return
        }
        if (response.status === 409 && result.error !== "not_approved") {
          setLink(undefined)
          setPhase("expired")
          return
        }
        setPhase(result.error === "not_approved" ? "waiting" : "retry")
      } catch {
        if (!stopped) setPhase("retry")
      }
      checking = false
      if (!stopped) timer = window.setTimeout(check, document.hidden ? 15000 : 4000)
    }
    timer = window.setTimeout(check, 3000)
    window.addEventListener("focus", check)
    return () => {
      stopped = true
      window.clearTimeout(timer)
      window.removeEventListener("focus", check)
    }
  }, [link, team, suite])
  if (link) return <>
    <CueLine cue="pair" />
    <strong>{link.code}</strong>
    <span role="status">{phase === "retry" ? (fr ? "Connexion interrompue. Nouvel essai automatique…" : "Connection interrupted. Retrying automatically…") :
      (fr ? "Si les codes correspondent, choisissez « Accepter l’association » dans l’autre onglet, puis revenez ici." : "If the codes match, choose “Accept pairing” in the other tab, then come back here.")}</span>
    <a href={link.url} target="_blank" rel="noreferrer">{fr ? "Ouvrir Open-bot AI" : "Open Open-bot AI"} ↗</a>
    <Button onClick={() => { setLink(undefined); setPhase("choose") }}>{fr ? "Annuler" : "Cancel"}</Button>
  </>
  return <>
    <CueLine cue="managed" />
    {team && <strong>{fr ? "Toute l’équipe pourra utiliser ces crédits." : "Your whole team can spend these credits."}</strong>}
    {phase === "expired" && <span role="alert">{fr ? "Lien expiré. Si le paiement est fait, utilisez vos crédits existants." : "Link expired. If you already paid, use your existing credits."}</span>}
    {phase === "retry" && <span role="alert">{fr ? "Impossible de démarrer. Réessayez." : "Couldn’t start pairing. Try again."}</span>}
    <span>{fr ? "Après confirmation, Open-bot AI deviendra votre service de clavardage par défaut." : "Once you accept pairing, Open-bot AI will become your default for chat."}</span>
    <Button variant="outlined" disabled={phase === "opening"} onClick={() => start("setup-subscription")}>{fr ? "Abonnement · crédits mensuels" : "Subscription · monthly credits"} ↗</Button>
    <Button variant="outlined" disabled={phase === "opening"} onClick={() => start("setup-payg")}>{fr ? "À la carte · crédits sans expiration" : "Pay as you go · credits never expire"} ↗</Button>
    <Button disabled={phase === "opening"} onClick={() => start("existing")}>{fr ? "J’ai déjà des crédits" : "I already have credits"} ↗</Button>
  </>
}

export function ManagedAI({ fr, onChanged, onAuto }: { fr: boolean; onChanged?: () => void; onAuto?: () => void }) {
  const [suite, setSuite] = useState(!!onAuto)
  const [state, setState] = useState<Status>()
  const [key, setKey] = useState("")
  const [failed, setFailed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [pair, setPair] = useState<{url:string;code:string}>()
  const [refusal, setRefusal] = useState("")
  async function update(method: string,action?:string,extra?:Record<string, unknown>) {
    setBusy(true)
    setFailed(false)
    setRefusal("")
    try {
      const response = await fetch("/api/managed-ai", {
        method,
        headers: { "content-type": "application/json" },
        body: method === "GET" ? undefined : JSON.stringify({ action, suite: action === "services" ? !state?.suite : suite, team: state?.team, key: method === "PUT" && !action ? key.trim() : undefined, ...extra }),
      })
      if (!response.ok) {
        const { error } = await response.json().catch(() => ({ error: "" }))
        if (error === "plus_required") return setRefusal(fr ? "Ce fournisseur nécessite un forfait Plus actif." : "This provider requires an active Plus plan.")
        throw Error()
      }
      if(action==="pair")return setPair(await response.json())
      setPair(undefined)
      setState(await response.json())
      setKey("")
      if (method !== "GET") {
        window.dispatchEvent(new Event("ob-managed-ai-change"))
        onChanged?.()
      }
    } catch {
      setFailed(true)
    } finally {
      setBusy(false)
    }
  }
  useEffect(() => { void update("GET") }, [])
  return <Paper variant="outlined" sx={{ display: "grid", gap: 1.5, p: 2 }}>
    <strong>Open-bot AI · M2TechSolutions</strong>
    {state?.editable && <>
      {!state.connected && <label><input type="checkbox" checked={suite} onChange={e => setSuite(e.target.checked)} />
        {fr ? "Utiliser tous les services disponibles" : "Use all available services"}</label>}
      {state.connected && <Button disabled={busy} onClick={() => update("PUT", "services")}>
        {state.suite ? (fr ? "Désactiver les services supplémentaires" : "Disable additional services") :
          (fr ? "Activer tous les services" : "Enable all services")}</Button>}
      <small>{fr ? "Les autres fournisseurs configurés gardent la priorité. Ces services utilisent des crédits et peuvent envoyer des enregistrements, des images, des captures d’écran, des extraits d’activité, des requêtes de recherche et de la mémoire aux fournisseurs d’IA. Redémarrez le bureau après un changement." :
        "Your configured providers take priority. These services spend credits and can send recordings, images, screenshots, activity excerpts, search queries and memory to AI providers. Restart the desktop after changes."}</small>
      {state.connected && state.suite && state.features?.includes("model3d") && <small>{fr ?
        "Crédits par création · retouche 5, masque 6,25, vidéo 18,75, 3D (GLB) 100." :
        "Credits per result · edit 5, inpaint 6.25, video 18.75, 3D (GLB) 100."}</small>}
      {state.connected && state.suite && !!state.meshy?.length && <details>
        <summary>Meshy AI · {state.meshy.length} {fr ? "opérations" : "operations"}</summary>
        <small>{fr ? "Utilisez gen-3d meshy pour envoyer des images, modèles et vidéos à Meshy. Le tarif dépend de la tâche. Vérifiez le devis avec --quote." :
          "Use gen-3d meshy to send images, models and video to Meshy. Pricing varies by task. Check the maximum with --quote."}</small>
        <ul>{state.meshy.map(op => <li key={op}><code>{op}</code></li>)}</ul>
      </details>}
      {state.connected && state.suite && state.features && <span>{fr ? "Services disponibles" : "Available services"} · {[
        ["stt","Transcription","Transcription"],["tts","Speech","Synthèse vocale"],["realtime","Live voice","Voix en direct"],
        ["webSearch","Web search","Recherche Web"],["embeddings","Memory","Mémoire"],["system1","Navigation","Navigation"],["watchdog","Watchdog","Surveillance"],
        ["image","Images","Images"],["imageEdit","Image editing","Retouche"],["video","Video","Vidéo"],["model3d","3D","3D"],
      ].filter(([key]) => state.features?.includes(key)).map(row => row[fr ? 2 : 1]).join(", ")}</span>}
    </>}
    {state && onAuto && state.editable && !state.connected ? <GuidedPair suite={suite} fr={fr} team={state.team} complete={status => {
      setState(status)
      if (status.autoAvailable && Number(status.credits) > 0) onAuto()
    }} /> : state && <>
      {onAuto && !state.unavailable && <CueLine cue={
        !state.editable ? "shared" : pair ? failed ? "pair-retry" : "pair" :
        !state.connected ? "managed" : !state.autoAvailable ? "no-models" :
        Number(state.credits) > 0 ? "auto" : "no-credits"
      } />}
      <span>{state.team ? (fr ? "Équipe" : "Team") : (fr ? "Personnel" : "Personal")} · {state.connected ? (fr ? "Connecté" : "Connected") : (fr ? "Facultatif" : "Optional")} {state.plan && ` · ${state.plan} · ${state.credits} ${fr ? "crédits" : "credits"}`}</span>
      {state.editable ? <>
        {!pair && <a href={state.origin} target="_blank" rel="noreferrer">{fr ? "Forfaits et utilisation" : "Plans and usage"}</a>}
        {state.connected ? <>
          {onAuto && !state.unavailable && (state.autoAvailable && Number(state.credits)>0 ?
            <Button variant="contained" disabled={busy} onClick={onAuto}>{fr ? "Utiliser Open-bot AI · Auto" : "Use Open-bot AI · Auto"}</Button> :
            <span role="status">{!state.autoAvailable ? (fr ? "Auto est indisponible. Choisissez un autre modèle." : "Auto is unavailable. Choose another model.") : (fr ? "Solde insuffisant. Ajoute des crédits, puis actualise." : "Add credits, then refresh your balance.")}</span>)}
          <div><Button disabled={busy} onClick={() => update("PUT","refresh")}>{fr ? "Actualiser" : "Refresh"}</Button>
          <Button disabled={busy} onClick={() => update("DELETE")}>{fr ? "Déconnecter" : "Disconnect"}</Button></div>
          {!state.unavailable && !!state.providers?.length && state.provider && <ProviderPicker fr={fr} state={state} busy={busy}
            choose={provider => update("PUT", "provider", { provider })} />}
          {refusal && <span role="alert">{refusal}</span>}</> : <>
          {pair ? <><a href={pair.url} target="_blank" rel="noreferrer">{fr ? "Autoriser cette installation" : "Authorize this installation"} · {pair.code}</a>
            <span>{fr ? "Vérifie le code dans le portail, autorise, puis reviens ici dans les cinq minutes." : "Match the code in the portal, authorize, then return here within five minutes."}</span>
            <Button disabled={busy} onClick={() => update("PUT","claim")}>{fr ? "Terminer la connexion" : "Finish connecting"}</Button>
            <Button disabled={busy} onClick={() => update("POST","pair")}>{fr ? "Nouveau code" : "New code"}</Button></> :
            <Button disabled={busy} onClick={() => update("POST","pair")}>{fr ? "Connexion avec Open-bot AI" : "Connect with Open-bot AI"}</Button>}
          {!pair && <details><summary>{fr ? "Utiliser une clé API" : "Use an API key"}</summary>
          <TextField type="password" label={fr ? "Clé API Open-bot AI" : "Open-bot AI API key"} value={key} onChange={e => setKey((e.target as HTMLInputElement).value)} />
          <div><Button variant="contained" disabled={busy || !key.trim()} onClick={() => update("PUT")}>{fr ? "Connecter" : "Connect"}</Button></div>
          </details>}
        </>}
      </> : <span>{fr ? "Géré par votre équipe" : "Managed by your team"}</span>}
    </>}
    {(failed || state?.unavailable) && <span role="alert">{fr ? "Connexion impossible. Vérifiez la clé et le service." : "Could not connect. Check the key and service."}<Button disabled={busy} onClick={() => update("GET")}>{fr ? "Actualiser" : "Refresh"}</Button></span>}
  </Paper>
}
