import Button from "@shpaw415/mui-lite/Button"
import Paper from "@shpaw415/mui-lite/Paper"
import TextField from "@shpaw415/mui-lite/TextField"
import { useEffect, useRef, useState } from "react"
import { CueLine } from "./narration"

type Status = {
  team: boolean
  editable: boolean
  origin: string
  connected: boolean
  credits?: number
  plan?: string
  chat?: { id: string }[]
  unavailable?: boolean
}

type Plan = "setup-payg" | "setup-subscription" | "existing"

function GuidedPair({ fr, team, complete }: { fr: boolean; team: boolean; complete: (status: Status) => void }) {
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
          body: JSON.stringify({ action: "claim", team, code: link.code }), signal: AbortSignal.timeout(15000),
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
  }, [link, team])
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
    <small>{fr ? "Paiements de test uniquement. Accès au clavardage limité." : "Test payments only. Chat access is restricted."}</small>
  </>
}

export function ManagedAI({ fr, onChanged, onAuto }: { fr: boolean; onChanged?: () => void; onAuto?: () => void }) {
  const [state, setState] = useState<Status>()
  const [key, setKey] = useState("")
  const [failed, setFailed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [pair, setPair] = useState<{url:string;code:string}>()
  async function update(method: string,action?:string) {
    setBusy(true)
    setFailed(false)
    try {
      const response = await fetch("/api/managed-ai", {
        method,
        headers: { "content-type": "application/json" },
        body: method === "GET" ? undefined : JSON.stringify({ action,team: state?.team, key: method === "PUT" && !action ? key.trim() : undefined }),
      })
      if (!response.ok) throw Error()
      if(action==="pair")return setPair(await response.json())
      setPair(undefined)
      setState(await response.json())
      setKey("")
      if (method !== "GET") onChanged?.()
    } catch {
      setFailed(true)
    } finally {
      setBusy(false)
    }
  }
  useEffect(() => { void update("GET") }, [])
  return <Paper variant="outlined" sx={{ display: "grid", gap: 1.5, p: 2 }}>
    <strong>Open-bot AI · M2TechSolutions · {fr ? "Préproduction" : "Staging"}</strong>
    {state && onAuto && state.editable && !state.connected ? <GuidedPair fr={fr} team={state.team} complete={status => {
      setState(status)
      if (status.chat?.length && Number(status.credits) > 0) onAuto()
    }} /> : state && <>
      {onAuto && !state.unavailable && <CueLine cue={
        !state.editable ? "shared" : pair ? failed ? "pair-retry" : "pair" :
        !state.connected ? "managed" : !state.chat?.length ? "no-models" :
        Number(state.credits) > 0 ? "auto" : "no-credits"
      } />}
      <span>{state.team ? (fr ? "Équipe" : "Team") : (fr ? "Personnel" : "Personal")} · {state.connected ? (fr ? "Connecté" : "Connected") : (fr ? "Facultatif" : "Optional")} {state.plan && ` · ${state.plan} · ${state.credits} ${fr ? "crédits" : "credits"}`}</span>
      {state.editable ? <>
        {!pair && <a href={state.origin} target="_blank" rel="noreferrer">{fr ? "Forfaits et utilisation" : "Plans and usage"}</a>}
        {state.connected ? <>
          {onAuto && !state.unavailable && (state.chat?.length && Number(state.credits)>0 ?
            <Button variant="contained" disabled={busy} onClick={onAuto}>{fr ? "Utiliser Open-bot AI · Auto" : "Use Open-bot AI · Auto"}</Button> :
            <span role="status">{!state.chat?.length ? (fr ? "Aucun modèle disponible pour ce compte." : "No chat models available for this account.") : (fr ? "Solde insuffisant. Ajoute des crédits, puis actualise." : "Add credits, then refresh your balance.")}</span>)}
          <div>{onAuto && !state.unavailable && <Button disabled={busy} onClick={() => update("GET")}>{fr ? "Actualiser" : "Refresh"}</Button>}
          <Button disabled={busy} onClick={() => update("DELETE")}>{fr ? "Déconnecter" : "Disconnect"}</Button></div></> : <>
          {pair ? <><a href={pair.url} target="_blank" rel="noreferrer">{fr ? "Autoriser cette installation" : "Authorize this installation"} · {pair.code}</a>
            <span>{fr ? "Vérifie le code dans le portail, autorise, puis reviens ici dans les cinq minutes." : "Match the code in the portal, authorize, then return here within five minutes."}</span>
            <Button disabled={busy} onClick={() => update("PUT","claim")}>{fr ? "Terminer la connexion" : "Finish connecting"}</Button>
            <Button disabled={busy} onClick={() => update("POST","pair")}>{fr ? "Nouveau code" : "New code"}</Button></> :
            <Button disabled={busy} onClick={() => update("POST","pair")}>{fr ? "Connexion avec OpenAuthster" : "Connect with OpenAuthster"}</Button>}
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
