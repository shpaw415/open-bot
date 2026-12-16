import Button from "@shpaw415/mui-lite/Button"
import Paper from "@shpaw415/mui-lite/Paper"
import TextField from "@shpaw415/mui-lite/TextField"
import { useEffect, useState } from "react"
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
    {state && <>
      {onAuto && !state.unavailable && <CueLine cue={
        !state.editable ? "shared" : pair ? failed ? "pair-retry" : "pair" :
        !state.connected ? "managed" : !state.chat?.length ? "no-models" :
        Number(state.credits) > 0 ? "auto" : "no-credits"
      } />}
      <span>{state.team ? (fr ? "Équipe" : "Team") : (fr ? "Personnel" : "Personal")} · {state.connected ? (fr ? "Connecté" : "Connected") : (fr ? "Facultatif" : "Optional")} {state.plan && ` · ${state.plan} · ${state.credits} ${fr ? "crédits" : "credits"}`}</span>
      {state.editable ? <>
        {onAuto && !pair ? <>
          {state.team && <strong>{fr ? "Toute l’équipe pourra utiliser ces crédits." : "Your whole team can spend these credits."}</strong>}
          <span>{fr ? "Paiements de test uniquement. Accès au clavardage limité. Compare les options, puis reviens ici pour associer ton compte." : "Test payments only. Chat access is restricted. Compare options, then come back here to connect your account."}</span>
          <a href={`${state.origin}/#setup-subscription`} target="_blank" rel="noreferrer">{fr ? "Abonnement · crédits mensuels" : "Subscription · monthly credits"} ↗</a>
          <a href={`${state.origin}/#setup-payg`} target="_blank" rel="noreferrer">{fr ? "À la carte · crédits sans expiration" : "Pay as you go · credits never expire"} ↗</a>
        </> : !pair && <a href={state.origin} target="_blank" rel="noreferrer">{fr ? "Forfaits, utilisation et clés API" : "Plans, usage and API keys"}</a>}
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
