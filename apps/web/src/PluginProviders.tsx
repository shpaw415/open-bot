import Button from "@shpaw415/mui-lite/Button"
import Paper from "@shpaw415/mui-lite/Paper"
import { useEffect, useRef, useState } from "react"
import TextField from "./TextField"

const labels = {
  image: ["Image prompts", "Descriptions d’images"], video: ["Video prompts", "Descriptions de vidéos"],
  model3d: ["3D prompts", "Descriptions 3D"], stt: ["Audio recordings", "Enregistrements audio"],
  tts: ["Text to read aloud", "Texte à lire"], embedding: ["Memory content and queries", "Contenu et requêtes de mémoire"],
}
type Selection = {kind: keyof typeof labels; id:string; model:string}
type KeyPool = {
  mode: "primary" | "failover" | "rotate"
  keys: {index: number; status: number | null; cooldownUntil: number}[]
}
type PoolAction = {action: "addKey"; key: string} | {action: "removeKey"; index: number} | {action: "poolMode"; mode: string}
type Provider = {
  pool?: KeyPool
  kind?: Selection["kind"] | "chat"
  path?: string
  id: string; plugin: string; name: string; baseUrl: string; vault: string | null
  protocol?: "openai-compatible" | "anthropic-messages" | "openai-responses" | "adapter" | "cli" | "acp"
  sandbox?: boolean; image?:string; header?:string; discoveryPath?:string; oauth?:string; issuer?:string; scope?:string
  runtime?: string
  argv?: string[]
  staleGrant?: boolean
  entry?: string
  digest?: string
  authorized: boolean; locked: boolean; enabled: boolean; discovery: boolean; models: string[]
}
const endpoint = "/api/providers/plugins"

export function PluginProviders({fr, onChanged}: {fr: boolean; onChanged: () => void}) {
  const [providers, setProviders] = useState<Provider[]>([])
  const [selections, setSelections] = useState<Selection[]>([])
  function update(rows: Provider[], picks: Selection[] = []) {
    setProviders(rows)
    setSelections(picks)
  }
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    fetch(endpoint, {signal: controller.signal}).then(async response => {
      if (!response.ok) throw Error()
      const result = await response.json()
      update(result.providers ?? [], result.selections)
    }).catch(() => { if (!controller.signal.aborted) setFailed(true) })
    return () => controller.abort()
  }, [])
  if (failed) return <p role="alert">{fr ? "Extensions indisponibles" : "Plugin providers unavailable"}</p>
  return <>{selections.map(s => <Paper key={s.kind} style={{padding:12, marginBottom:12, overflowWrap:"anywhere"}}>
    {labels[s.kind][Number(fr)]} · {s.model} · {providers.find(p => p.id === s.id && p.enabled && p.authorized && !p.locked && p.models.includes(s.model))?.name ?? (fr ? "Indisponible" : "Unavailable")}
    <Button onClick={async () => {
      try {
        const response = await fetch(endpoint, {method:"POST", headers:{"Content-Type":"application/json","X-Open-Bot-Provider":"1"},body:JSON.stringify({...s,action:"reset"})})
        if (!response.ok) throw Error()
        const result = await response.json()
        update(result.providers,result.selections)
        onChanged()
      } catch { setFailed(true) }
    }}>{fr ? "Rétablir le fournisseur intégré" : "Use built-in provider"}</Button>
    {s.kind === "embedding" && <p>{fr ? "Après tout changement, redémarrez le bureau et reconstruisez l’index." : "After changing this model, restart the desktop and rebuild the index."}</p>}
  </Paper>)}{providers.map(p => <PluginProviderCard key={JSON.stringify([p.id,p.baseUrl])} p={p} fr={fr} update={(rows,picks,refresh) => {
    update(rows,picks)
    if (!refresh) onChanged()
  }} />)}</>
}

function PoolControls({pool, fr, busy, send}: {
  pool: KeyPool; fr: boolean; busy: boolean; send: (request: PoolAction | "refresh") => void
}) {
  const input = useRef<HTMLInputElement>(null)
  const [filled, setFilled] = useState(false)
  function add() {
    const key = input.current?.value.trim()
    if (!key || busy || pool.keys.length >= 4) return
    input.current!.value = ""
    setFilled(false)
    send({action:"addKey", key})
  }
  return <fieldset disabled={busy} style={{minWidth:0, margin:"8px 0", fontSize:"0.9em"}}>
    <legend>{fr ? "Groupe de clés" : "Key pool"} · {pool.keys.length}/4</legend>
    <label>Mode <select value={pool.mode} style={{maxWidth:"100%"}} onChange={e => send({action:"poolMode", mode:e.currentTarget.value})}>
      <option value="primary">{fr ? "Clé principale uniquement" : "Primary only"}</option>
      <option value="failover">{fr ? "Basculement" : "Failover"}</option>
      <option value="rotate">{fr ? "Rotation" : "Rotate"}</option>
    </select></label>
    <Button disabled={busy} onClick={() => send("refresh")}>{fr ? "Actualiser l’état" : "Refresh status"}</Button>
    <div>{fr ? "Nouvel essai avec une autre clé à la même adresse uniquement en cas d’erreur HTTP 401, 429 ou 503 avant le début du flux." : "Retries use another key at the same destination only for HTTP 401, 429 or 503 before streaming starts."}</div>
    <ul aria-live="polite" style={{paddingLeft:18, margin:"6px 0"}}>
      {pool.keys.map(({index,status,cooldownUntil}) => <li key={index}>
        {index === 0 ? (fr ? "Principale" : "Primary") : `${fr ? "Clé" : "Key"} ${index + 1}`} · {status === null ? (fr ? "Aucun état HTTP" : "No HTTP status") : `${fr ? "Dernier code HTTP" : "Last HTTP"} ${status}`}
        {cooldownUntil > Date.now() && <> · {fr ? "En pause jusqu’au" : "Cooldown until"} <time dateTime={new Date(cooldownUntil).toISOString()}>{new Date(cooldownUntil).toLocaleString(fr ? "fr-CA" : "en-US")}</time></>}
        {index > 0 && <Button disabled={busy} onClick={() => send({action:"removeKey",index})}>{fr ? "Retirer la clé" : "Remove key"} {index + 1}</Button>}
      </li>)}
    </ul>
    {pool.keys.length < 4 && <>
      <label>{fr ? "Clé API supplémentaire" : "Additional API key"} <input ref={input} type="password" autoComplete="new-password" style={{maxWidth:"100%"}} onInput={e => setFilled(!!e.currentTarget.value.trim())} /></label>
      <Button disabled={busy || !filled} onClick={add}>{fr ? "Ajouter une clé" : "Add key"}</Button>
    </>}
    <div>{fr ? "Remplacer la clé principale conserve les autres clés. Révoquer l’accès supprime toutes les clés." : "Replacing the primary key keeps the other keys. Revoking access removes all keys."}</div>
  </fieldset>
}

export function PluginProviderCard({p, fr, update}: {p: Provider; fr: boolean; update: (rows: Provider[], picks?: Selection[], refresh?: boolean) => void}) {
  const service = p.kind && p.kind !== "chat" ? p.kind : null
  const [model,setModel] = useState(p.models[0])
  const [key, setKey] = useState("")
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState("")
  const [pair,setPair]=useState<{url:string;code?:string;state:string}>()
  const protocol = p.protocol ?? "openai-compatible"
  const protocolLabel = {
    acp: "Agent Client Protocol (ACP)",
    cli: "CLI",
    "openai-compatible": fr ? "Compatible avec OpenAI" : "OpenAI-compatible",
    "anthropic-messages": "Anthropic Messages",
    "openai-responses": "OpenAI Responses",
    adapter: fr ? "Adaptateur TypeScript" : "TypeScript adapter",
  }[protocol]
  async function send(request: PoolAction | "refresh" | "authorize" | "select" | "discover" | "test" | "revoke" | "oauth-start" | "oauth-finish") {
    const action = typeof request === "string" ? request : request.action
    setBusy(true)
    setMessage("")
    try {
      const payload = typeof request !== "string" ? request : {
        action, state:action==="oauth-finish"?pair?.state:undefined, model:action === "select" ? model : undefined, key: action === "authorize" && p.vault ? key.trim() : undefined,
      }
      const response = await fetch(endpoint, action === "refresh" ? {cache:"no-store"} : {
        method: "POST", headers: {"Content-Type":"application/json", "X-Open-Bot-Provider":"1"},
        body: JSON.stringify({id:p.id, baseUrl:p.baseUrl, ...payload}),
      })
      if (!response.ok) throw Error()
      const result = await response.json()
      if (action==="oauth-start") {setPair(result);return}
      if (action==="oauth-finish" || action==="revoke") setPair(undefined)
      update(result.providers,result.selections,action === "refresh")
      if (action === "authorize" || action === "revoke") setKey("")
      if (result.syncPending) {
        setMessage(fr ? "Enregistré. Synchronisation du bureau en attente." : "Saved. Desktop sync pending.")
        return
      }
      setMessage(action === "test" ? (fr ? "Connexion réussie" : "Connection successful") : (fr ? "Mis à jour" : "Updated"))
    } catch {
      setMessage(fr ? "Échec. Actualisez et vérifiez le fournisseur et sa clé." : "Action failed. Reload and check the provider and its key.")
    } finally { setBusy(false) }
  }
  return <Paper style={{padding:16, marginBottom:16, overflowWrap:"anywhere"}}>
    <strong>{p.name} · {fr ? "Extension :" : "Plugin:"} {p.plugin}</strong>
    <p><code dir="ltr">{p.baseUrl}{p.path}</code> · {p.authorized ? (fr ? "Autorisé" : "Authorized") : (fr ? "Non autorisé" : "Not authorized")}</p>
    <p>{fr ? "Protocole :" : "Protocol:"} {protocolLabel}</p>
    {(p.header || p.discoveryPath || p.image) && <p>{[p.header,p.discoveryPath,p.image].filter(Boolean).join(" · ")}</p>}
    {p.runtime && p.argv && <p><code dir="ltr">{JSON.stringify(p.argv)}</code></p>}
    {protocol === "adapter" && <p>
      <code>{p.entry} · SHA-256 {p.digest?.slice(0, 12)}</code><br />
      {fr ? "Ce code peut lire et modifier les messages, les résultats des outils et les réponses. Une modification du code exige une nouvelle autorisation." : "This code can read and change messages, tool results and replies. Changes to the code require new authorization."}
    </p>}
    <details><summary>{p.models.length} {fr ? "modèles" : "models"}</summary>{p.models.join(", ")}</details>
    {p.locked ? <p>{fr ? "Verrouillé par l’équipe" : "Team locked"}</p> : <>
      {!p.enabled ? <p>{fr ? "Extension désactivée" : "Plugin disabled"}</p> : <>
        {service ? <p>{fr ? "Données envoyées après sélection du modèle : " : "Sent after selecting a model: "}{labels[service][Number(fr)]}</p> : p.sandbox ? <p>{fr?"Chaque tour utilise un conteneur temporaire hors ligne, sans accès au bureau.":"Each turn uses a disposable offline container without desktop access."}</p> : p.runtime ? <p>{p.argv
          ? (fr ? "Cette commande reçoit le texte de la conversation et s’exécute à chaque tour avec accès à vos fichiers, au réseau et à votre session sur le bureau." : "This command receives the conversation text and runs each turn with access to desktop files, the network and your desktop login.")
          : (fr ? "Demandez à votre administrateur de configurer ce programme." : "Ask your administrator to configure this runtime.")}</p>
          : <p>{fr ? "Autoriser le bureau et ses agents à transmettre les conversations, pièces jointes et résultats des outils à cette adresse." : "Allow your desktop and agents to send conversations, attachments and tool results to this address."}</p>}
        {(!p.runtime || p.argv) && <>
        {!service && <p>{fr ? "Le test envoie « Hi » et peut être facturé." : "Testing sends “Hi” and may incur charges."}
          {protocol === "openai-responses" && (fr ? " La réponse peut utiliser jusqu’à 16 jetons de sortie." : " The response can use up to 16 output tokens.")}
        </p>}
        {p.oauth && <div>
          <p>OAuth · {p.oauth} · {p.issuer ?? (fr?"Configuration manquante":"Missing operator configuration")} · {p.scope}</p>
          <Button disabled={!p.issuer || busy} onClick={()=>send("oauth-start")}>{fr?"Démarrer la connexion":"Start sign-in"}</Button>
          {pair && <p><a target="_blank" rel="noopener noreferrer" href={pair.url}>{fr?"Se connecter":"Sign in"}</a> <code>{pair.code}</code>
            <Button disabled={busy} onClick={()=>send("oauth-finish")}>{fr?"Terminer la connexion":"Finish sign-in"}</Button></p>}
        </div>}
        {!p.oauth && p.vault && <TextField type="password" autoComplete="new-password" value={key} label={`${fr ? "Clé API dédiée" : "Dedicated API key"} · ${p.vault}`} onChange={e => setKey((e.target as HTMLInputElement).value)} />}
        {!p.oauth && (!p.authorized || p.vault) && <Button disabled={busy || (!!p.vault && !key.trim())} onClick={() => send("authorize")}>
          {p.runtime ? (fr ? "Autoriser la commande" : "Authorize command") : p.authorized ? (fr ? "Remplacer la clé principale" : "Replace primary key") : (fr ? "Autoriser cette adresse" : "Authorize destination")}
        </Button>}
        {p.authorized && p.vault && p.pool && <PoolControls pool={p.pool} fr={fr} busy={busy} send={send} />}
        {p.authorized && p.discovery && <Button disabled={busy} onClick={() => send("discover")}>{fr ? "Découvrir les modèles" : "Discover models"}</Button>}
        {p.authorized && (service ? <div>
          <select aria-label={fr ? "Modèle" : "Model"} style={{maxWidth:"100%"}} value={model} onChange={e => setModel(e.target.value)}>
            {p.models.map(m => <option key={m}>{m}</option>)}
          </select>
          <Button disabled={busy} onClick={() => send("select")}>{fr ? "Utiliser ce modèle" : "Use this model"}</Button>
        </div> : <Button disabled={busy || !p.models.length} onClick={() => send("test")}>{fr ? "Tester la connexion" : "Test connection"}</Button>)}
        </>}
      </>}
    </>}
    {(p.authorized || p.staleGrant) && <Button disabled={busy} onClick={() => send("revoke")}>{fr ? "Révoquer" : "Revoke access"}</Button>}
    <div role="status">{busy ? "…" : message}</div>
  </Paper>
}
