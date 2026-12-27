import Button from "@shpaw415/mui-lite/Button"
import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react"
import {
  type AgentUI,
  dialogData,
  type Field,
  validSubmission,
} from "../../../packages/agent-ui"
import AccessibleDialog from "./AccessibleDialog"
import type { Question } from "./AgentQuestions"
import { api } from "./api"
import { isTopOverlay } from "./dialog-a11y"
import {
  isProtectedEmbedRoute,
  usePluginEmbedsOptional,
} from "./plugin-embed-context"
import {
  ModalSlotWorkspace,
  parseModalDashboardSlots,
} from "./plugin-modal-slots"
import { pluginTabs } from "./plugin-tabs"
import { FrameTheme } from "./plugin-theme"
import { usePluginsOptional } from "./plugin-ui"
import "./agent-dialog.css"

type Data = Record<string, unknown>
type DialogThemePayload = {
  mode: "light" | "dark"
  tokens: Record<string, string>
} | null
type Props = {
  account?: string
  item: Question
  ui: AgentUI
  en: boolean
  onClose: () => void
  answered: (id: string, receipt: string) => void
}

function initial(ui: AgentUI): Data {
  if (ui.engine !== "json") return {}
  return Object.fromEntries(
    ui.components.flatMap((c) => {
      if (!("id" in c)) return []
      const fallback =
        c.type === "switch" || c.type === "checkbox"
          ? false
          : c.type === "slider"
            ? (c.min ?? 0)
            : c.type === "color"
              ? "#000000"
              : ""
      return [[c.id, c.default ?? fallback]]
    }),
  )
}

function NativeField({
  field: f,
  value,
  change,
}: {
  field: Field
  value: unknown
  change: (v: unknown) => void
}) {
  const id = useId()
  const text = String(value ?? "")
  const title = f.label + (f.required ? " *" : "")
  if (f.type === "radio")
    return (
      <fieldset>
        <legend>{title}</legend>
        {f.options?.map((o) => (
          <label key={o}>
            <input
              type="radio"
              name={id}
              checked={text === o}
              required={f.required}
              onChange={() => change(o)}
            />{" "}
            {o}
          </label>
        ))}
      </fieldset>
    )
  if (f.type === "switch" || f.type === "checkbox")
    return (
      <label className="ob-dialog-check">
        <input
          type="checkbox"
          role={f.type === "switch" ? "switch" : undefined}
          checked={value === true}
          required={f.required}
          onChange={(e) => change(e.currentTarget.checked)}
        />
        {title}
      </label>
    )
  const common = { id, required: f.required, value: text }
  return (
    <div>
      <label htmlFor={id}>
        {title}
        {f.type === "slider" && <output> · {text}</output>}
      </label>
      {f.type === "textarea" ? (
        <textarea
          {...common}
          rows={3}
          maxLength={2000}
          onChange={(e) => change(e.currentTarget.value)}
        />
      ) : f.type === "select" ? (
        <select {...common} onChange={(e) => change(e.currentTarget.value)}>
          <option value="">—</option>
          {f.options?.map((o) => (
            <option key={o} value={o}>
              {o}
            </option>
          ))}
        </select>
      ) : (
        <input
          {...common}
          type={f.type === "slider" ? "range" : f.type}
          min={f.min}
          max={f.max}
          step={f.type === "number" || f.type === "slider" ? "any" : undefined}
          maxLength={2000}
          onChange={(e) =>
            change(
              (f.type === "number" || f.type === "slider") &&
                e.currentTarget.value !== ""
                ? e.currentTarget.valueAsNumber
                : e.currentTarget.value,
            )
          }
        />
      )}
    </div>
  )
}

// Grant only one private channel to the original document. No host RPC,
// session identifier, dashboard SDK or question endpoint is sent to it.
function frameDocument(
  html: string,
  draft: Data,
  en: boolean,
  theme: DialogThemePayload,
) {
  const json = JSON.stringify(draft).replaceAll("<", "\\u003c")
  const safeTheme = theme
    ? {
        mode: theme.mode === "dark" ? "dark" : "light",
        tokens: Object.fromEntries(
          Object.entries(theme.tokens).filter(
            ([k, v]) =>
              /^[a-z0-9-]+$/i.test(k) &&
              typeof v === "string" &&
              v.length <= 64 &&
              !/[;{}<>\\]/.test(v),
          ),
        ),
      }
    : null
  const themeJson = JSON.stringify(safeTheme).replaceAll("<", "\\u003c")
  const cssVars = safeTheme
    ? Object.entries(safeTheme.tokens)
        .map(([k, v]) => `--ob-${k}:${v}`)
        .join(";")
    : ""
  const colorScheme = safeTheme?.mode ?? "light dark"
  return `<!doctype html><html lang="${en ? "en" : "fr"}"><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'; worker-src 'none'">
<meta name="referrer" content="no-referrer">
<meta name="color-scheme" content="${colorScheme}">
<style>:root{${cssVars}}body{margin:0;font:16px system-ui;background:transparent;color:var(--ob-text,inherit)}.ob-app{background:transparent!important}open-bot-dashboard{display:block;width:100%;min-height:180px;box-sizing:border-box;border-radius:12px}html[data-ob-slots="1"],html[data-ob-slots="1"] body{overflow-y:hidden!important;height:auto!important;min-height:0!important}html[data-ob-slots="1"] .ob-app{min-height:0!important}</style>
<script>
(()=>{
  const {port1,port2}=new MessageChannel()
  const post=port1.postMessage.bind(port1)
  const stringify=JSON.stringify
  const rAF=typeof window.requestAnimationFrame==='function'?window.requestAnimationFrame.bind(window):fn=>setTimeout(fn,16)
  const MO=typeof window.MutationObserver==='function'?window.MutationObserver:null
  const RO=typeof window.ResizeObserver==='function'?window.ResizeObserver:null
  const qsa=Document.prototype.querySelectorAll
  const qs=Document.prototype.querySelector
  const getAttr=Element.prototype.getAttribute
  const setAttr=Element.prototype.setAttribute
  const getRect=Element.prototype.getBoundingClientRect
  const objEntries=Object.entries
  const arrFrom=Array.from
  const clone=typeof structuredClone==='function'?structuredClone.bind(window):(v=>JSON.parse(stringify(v)))
  const send=(op,data)=>post({op,data})
  let currentTheme=${themeJson}
  const themeListeners=new Set()
  const applyTheme=next=>{
    if(!next||typeof next!=='object') return
    const mode=next.mode==='dark'?'dark':'light'
    const tokens=next.tokens&&typeof next.tokens==='object'?next.tokens:{}
    currentTheme={mode,tokens}
    const meta=qs.call(document,'meta[name="color-scheme"]')
    if(meta) setAttr.call(meta,'content',mode)
    const rootStyle=document.documentElement&&document.documentElement.style
    if(rootStyle){
      for(const [k,v] of objEntries(tokens)){
        if(/^[a-z0-9-]+$/i.test(k)&&typeof v==='string'&&v.length<=64&&!/[;{}<>\\\\]/.test(v)){
          rootStyle.setProperty('--ob-'+k,v)
        }
      }
    }
    for(const fn of arrFrom(themeListeners)){
      try{fn(clone(currentTheme))}catch{}
    }
  }
  port1.onmessage=({data:msg})=>{
    if(msg&&msg.op==='theme') applyTheme(msg.data)
  }
  // Keyboard events inside the sandbox do not bubble to the host overlay.
  addEventListener('keydown',event=>{
    if(event.isTrusted && event.key==='Escape' && !event.isComposing) send('cancel')
  },true)
  const draft=${json}
  window.openbot=Object.freeze({dialog:Object.freeze({
    getData:()=>clone(draft),
    setDraft:value=>send('draft',value),
    submit:value=>send('submit',value),
    resize:px=>send('resize',px),
    cancel:()=>send('cancel'),
    getTheme:()=>currentTheme?clone(currentTheme):undefined,
    onTheme:fn=>{
      if(typeof fn!=='function') return ()=>{}
      themeListeners.add(fn)
      return ()=>themeListeners.delete(fn)
    }
  })})
  // Observe <open-bot-dashboard> target tags and report layout geometry safely.
  let lastSlotsJson=''
  let slotRaf=0
  let slotRo=null
  const observed=new WeakSet()
  const resolveSlotHeight=raw=>{
    if(!raw) return ''
    const s=String(raw).trim().toLowerCase()
    if(s==='compact') return '240px'
    if(s==='medium') return '360px'
    if(s==='tall') return '520px'
    const n=Number(s.replace(/px$/i,''))
    if(!Number.isFinite(n)) return ''
    return Math.max(180,Math.min(1200,Math.round(n)))+'px'
  }
  const measureContentHeight=maxSlotBottom=>{
    const body=document.body
    if(!body) return Math.ceil(maxSlotBottom)
    const sy=window.scrollY||0
    let bottom=maxSlotBottom
    const children=body.children
    for(let i=0;i<children.length;i++){
      bottom=Math.max(bottom,getRect.call(children[i]).bottom+sy)
    }
    const cs=typeof window.getComputedStyle==='function'?window.getComputedStyle(body):null
    const padBottom=cs?(parseFloat(cs.paddingBottom)||0)+(parseFloat(cs.marginBottom)||0):0
    return Math.max(0,Math.ceil(bottom+padBottom))
  }
  const emitSlots=()=>{
    slotRaf=0
    if(!document.documentElement||!document.body) return
    const nodes=qsa.call(document,'open-bot-dashboard')
    if(!nodes.length){
      delete document.documentElement.dataset.obSlots
      const empty=stringify({contentHeight:0,slots:[]})
      if(empty!==lastSlotsJson){
        lastSlotsJson=empty
        send('dashboard-slots',{contentHeight:0,slots:[]})
      }
      return
    }
    if(document.documentElement.dataset.obSlots!=='1'){
      document.documentElement.dataset.obSlots='1'
      try{window.scrollTo(0,0)}catch{}
    }
    const sy=window.scrollY||0
    const sx=window.scrollX||0
    const slots=[]
    let maxBottom=0
    const cap=Math.min(nodes.length,24)
    for(let i=0;i<cap;i++){
      const el=nodes[i]
      if(getAttr.call(el,'aria-hidden')!=='true') setAttr.call(el,'aria-hidden','true')
      const synced=resolveSlotHeight(getAttr.call(el,'height'))
      if(synced){
        if(el.style.height!==synced&&(!el.style.height||el.style.height===el.dataset.obSyncedHeight)){
          el.style.height=synced
          el.dataset.obSyncedHeight=synced
        }
      }else if(el.dataset.obSyncedHeight&&el.style.height===el.dataset.obSyncedHeight){
        el.style.height=''
        delete el.dataset.obSyncedHeight
      }
      if(slotRo&&!observed.has(el)){
        observed.add(el)
        try{slotRo.observe(el)}catch{}
      }
      const r=getRect.call(el)
      const top=Math.round(r.top+sy)
      const left=Math.round(r.left+sx)
      const width=Math.round(r.width)
      const height=Math.round(r.height)
      if(top+height>maxBottom) maxBottom=top+height
      const slotId=getAttr.call(el,'data-slot-id')||getAttr.call(el,'id')||('slot_'+i)
      const pathAttr=getAttr.call(el,'path')
      slots.push({
        id:slotId,
        plugin:getAttr.call(el,'plugin')||'',
        tab:getAttr.call(el,'tab')||'',
        path:pathAttr!==null?pathAttr:undefined,
        rect:{top,left,width,height}
      })
    }
    const contentHeight=measureContentHeight(maxBottom)
    const payload={contentHeight,slots}
    const serialized=stringify(payload)
    if(serialized===lastSlotsJson) return
    lastSlotsJson=serialized
    send('dashboard-slots',payload)
  }
  const scheduleSlots=()=>{
    if(slotRaf) return
    slotRaf=rAF(emitSlots)
  }
  const startSlots=()=>{
    if(RO){
      slotRo=new RO(scheduleSlots)
      if(document.body){try{slotRo.observe(document.body)}catch{}}
    }
    if(MO&&document.documentElement){
      const mo=new MO(scheduleSlots)
      mo.observe(document.documentElement,{
        childList:true,
        subtree:true,
        attributes:true,
        attributeFilter:['plugin','tab','path','height','id','data-slot-id','style','class']
      })
    }
    addEventListener('resize',scheduleSlots)
    scheduleSlots()
  }
  if(document.readyState==='loading'){
    document.addEventListener('DOMContentLoaded',startSlots,{once:true})
  }else{
    startSlots()
  }
  addEventListener('load',scheduleSlots)
  parent.postMessage('ob-agent-dialog-ready','*',[port2])
})()
</script>${html}`
}

function DialogFrame({
  html,
  draft,
  title,
  en,
  theme,
  hasSlots,
  stageHeight,
  onMessage,
  onFail,
}: {
  html: string
  draft: Data
  title: string
  en: boolean
  theme: DialogThemePayload
  hasSlots: boolean
  stageHeight: number
  onMessage: (op: string, data: unknown) => void
  onFail: () => void
}) {
  const ref = useRef<HTMLIFrameElement>(null)
  const portRef = useRef<MessagePort | null>(null)
  const [failed, setFailed] = useState(false)
  const [height, setHeight] = useState(440)
  const handler = useRef(onMessage)
  handler.current = onMessage
  const failHandler = useRef(onFail)
  failHandler.current = onFail
  const themeRef = useRef(theme)
  themeRef.current = theme
  const [src] = useState(() => frameDocument(html, draft, en, theme))
  useEffect(() => {
    if (portRef.current && theme) {
      try {
        portRef.current.postMessage({ op: "theme", data: theme })
      } catch {}
    }
  }, [theme])
  useEffect(() => {
    const frame = ref.current
    if (!frame) return
    let port: MessagePort | undefined
    let loaded = false
    let closed = false
    const fail = () => {
      closed = true
      port?.close()
      if (portRef.current === port) portRef.current = null
      setFailed(true)
      failHandler.current()
    }
    const timeout = setTimeout(fail, 10000)
    function ready(event: MessageEvent) {
      if (
        closed ||
        port ||
        event.source !== frame?.contentWindow ||
        event.origin !== "null" ||
        event.data !== "ob-agent-dialog-ready" ||
        !event.ports[0]
      )
        return
      clearTimeout(timeout)
      port = event.ports[0]
      portRef.current = port
      if (themeRef.current) {
        try {
          port.postMessage({ op: "theme", data: themeRef.current })
        } catch {}
      }
      // Retire runaway widgets instead of repainting or writing storage indefinitely.
      let windowStart = Date.now()
      let count = 0
      port.onmessage = ({ data: msg }) => {
        if (closed || !msg) return
        if (Date.now() - windowStart >= 1000) {
          windowStart = Date.now()
          count = 0
        }
        if (++count > 240) return fail()
        if (msg.op === "resize" && Number.isFinite(msg.data))
          setHeight(Math.max(150, Math.min(1200, msg.data)))
        else handler.current(msg.op, msg.data)
      }
    }
    window.addEventListener("message", ready)
    frame.onload = () => {
      if (loaded) fail()
      else if (document.activeElement === document.body) frame.focus()
      loaded = true
    }
    frame.srcdoc = src
    return () => {
      closed = true
      clearTimeout(timeout)
      port?.close()
      if (portRef.current === port) portRef.current = null
      window.removeEventListener("message", ready)
      frame.onload = null
    }
  }, [src])
  if (failed)
    return (
      <p role="alert">
        {en
          ? "The custom view stopped. Close and reopen to retry."
          : "Vue interrompue. Fermez et rouvrez pour réessayer."}
      </p>
    )
  return (
    <iframe
      title={title}
      ref={ref}
      tabIndex={0}
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      allow="camera 'none'; microphone 'none'; geolocation 'none'; display-capture 'none'; clipboard-read 'none'; clipboard-write 'none'"
      style={{ height: hasSlots ? stageHeight : height }}
    />
  )
}

export function AgentDialog({
  account: accountProp = "",
  item,
  ui,
  en,
  onClose,
  answered,
}: Props) {
  const key = `ob-dialog:${item.id}`
  const embeds = usePluginEmbedsOptional()
  const pluginsStore = usePluginsOptional()
  const frameTheme = useContext(FrameTheme)
  const account = accountProp || embeds?.account || ""
  const overlayIdRef = useRef<symbol | null>(null)
  const [values, setValues] = useState<Data>(() => {
    try {
      const saved = JSON.parse(sessionStorage.getItem(key) ?? "null")
      if (saved?.expiresAt === item.expiresAt && dialogData(saved.data))
        return saved.data
    } catch {}
    return initial(ui)
  })
  const [started, start] = useState(false)
  const [review, setReview] = useState<Data | null>(null)
  const [rawSlots, setRawSlots] = useState<unknown[]>([])
  const [slotStageHeight, setSlotStageHeight] = useState(440)
  const [approvedKeys, setApprovedKeys] = useState<Set<string>>(() => new Set())
  const [previouslyApprovedIds, setPreviouslyApprovedIds] = useState<Set<string>>(
    () => new Set(),
  )
  const [standaloneProtected, setStandaloneProtected] = useState(() =>
    typeof window !== "undefined"
      ? isProtectedEmbedRoute(
          window.location.pathname + window.location.search,
          false,
          { allowDesk: true },
        )
      : false,
  )
  useEffect(() => {
    if (embeds) return
    const check = () =>
      setStandaloneProtected(
        isProtectedEmbedRoute(
          window.location.pathname + window.location.search,
          false,
          { allowDesk: true },
        ),
      )
    window.addEventListener("popstate", check)
    return () => window.removeEventListener("popstate", check)
  }, [embeds])
  const protectedRoute = embeds ? embeds.protectedForModal : standaloneProtected

  const liveTabs = useMemo(() => {
    if (
      !account ||
      !pluginsStore ||
      pluginsStore.status !== "ready" ||
      pluginsStore.error ||
      pluginsStore.identityKey !== account
    ) {
      return []
    }
    return pluginTabs(pluginsStore.plugins)
  }, [account, pluginsStore])
  const pluginsLoading = Boolean(
    account && pluginsStore && pluginsStore.status === "loading",
  )

  const dialogTheme: DialogThemePayload = useMemo(
    () =>
      frameTheme
        ? {
            mode: frameTheme.mode,
            tokens: { ...frameTheme.tokens } as Record<string, string>,
          }
        : null,
    [frameTheme],
  )

  // Clear slots & approvals when entering review, stopping view, navigating to a protected route, or switching account.
  useEffect(() => {
    if (!started || review || protectedRoute) {
      setRawSlots([])
    }
  }, [started, review, protectedRoute])
  useEffect(() => {
    setRawSlots([])
    setApprovedKeys(new Set())
    setPreviouslyApprovedIds(new Set())
  }, [account, item.id])

  const reviewTitle = useRef<HTMLHeadingElement>(null)
  useEffect(() => {
    if (review) reviewTitle.current?.focus()
  }, [review])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const name = useId()
  const clear = () => {
    try {
      sessionStorage.removeItem(key)
    } catch {}
  }
  useEffect(() => {
    const timer = setTimeout(
      () => {
        try {
          sessionStorage.removeItem(key)
        } catch {}
        onClose()
      },
      Math.max(0, item.expiresAt - Date.now()),
    )
    return () => clearTimeout(timer)
  }, [item.expiresAt, key, onClose])
  const t = (a: string, b: string) => (en ? a : b)
  const invalid = t(
    "Check the required fields and response size. Never include secrets.",
    "Vérifiez les champs obligatoires et la taille de la réponse. Aucun secret.",
  )
  const handleGuardedEscape = useCallback(() => {
    if (busy) return
    if (typeof document !== "undefined" && document.hidden) return
    if (!overlayIdRef.current || !isTopOverlay(overlayIdRef.current)) return
    onClose()
  }, [busy, onClose])
  const approveOne = useCallback((approvalKey: string, slotId: string) => {
    setApprovedKeys((prev) => {
      if (prev.has(approvalKey)) return prev
      const next = new Set(prev)
      next.add(approvalKey)
      return next
    })
    setPreviouslyApprovedIds((prev) => {
      if (prev.has(slotId)) return prev
      const next = new Set(prev)
      next.add(slotId)
      return next
    })
  }, [])
  const approveMany = useCallback(
    (frozenItems: readonly { key: string; slotId: string }[]) => {
      if (!frozenItems.length) return
      setApprovedKeys((prev) => {
        const next = new Set(prev)
        for (const entry of frozenItems) next.add(entry.key)
        return next
      })
      setPreviouslyApprovedIds((prev) => {
        const next = new Set(prev)
        for (const entry of frozenItems) next.add(entry.slotId)
        return next
      })
    },
    [],
  )
  const alwaysRequireConsent = useCallback(() => true, [])
  const clearSlotsOnFail = useCallback(() => {
    setRawSlots([])
  }, [])
  function save(data: Data) {
    setValues(data)
    setError("")
    try {
      if (dialogData(data))
        sessionStorage.setItem(
          key,
          JSON.stringify({ expiresAt: item.expiresAt, data }),
        )
      else clear()
    } catch {}
  }
  async function finish(reject: boolean) {
    if (busy) return
    const data = ui.engine !== "json" ? review : values
    if (!reject && !validSubmission(ui, data)) {
      setError(invalid)
      return
    }
    setBusy(true)
    try {
      await api(`/api/questions/${item.id}/answer`, {
        method: "POST",
        body: JSON.stringify(
          reject ? { action: "reject" } : { action: "submit", data },
        ),
      })
      clear()
      answered(
        item.id,
        reject ? t("Closed", "Fermé") : t("Response sent", "Réponse envoyée"),
      )
      onClose()
    } catch {
      setError(
        t(
          "Could not save. Check for secrets or an expired request.",
          "Envoi impossible. Vérifiez les secrets ou l’expiration de la demande.",
        ),
      )
      setBusy(false)
    }
  }
  const width = { small: 420, medium: 620, large: 960, fullscreen: "100vw" }[
    ui.size
  ]
  const full = ui.size === "fullscreen"
  const fallbackStageWidth = ui.size === "small" ? 380 : 600
  const runningFrame = ui.engine !== "json" && started && !review
  const hasValidSlots = useMemo(
    () =>
      runningFrame &&
      !protectedRoute &&
      parseModalDashboardSlots(rawSlots, {
        stageWidth: fallbackStageWidth,
        stageHeight: slotStageHeight,
      }).all.length > 0,
    [runningFrame, protectedRoute, rawSlots, fallbackStageWidth, slotStageHeight],
  )
  return (
    <AccessibleDialog
      open
      uiProtected
      overlayIdRef={overlayIdRef}
      aria-labelledby={name}
      suspendEscape={busy}
      onClose={busy ? undefined : onClose}
      slotProps={{
        paper: {
          style: {
            width,
            maxWidth: full ? "100vw" : "calc(100vw - 24px)",
            height: full
              ? "100dvh"
              : hasValidSlots
                ? "min(780px, calc(100dvh - 32px))"
                : undefined,
            maxHeight: full ? "100dvh" : "calc(100dvh - 32px)",
            margin: 0,
            overflow: "hidden",
            background: "var(--ob-surface)",
            color: "var(--ob-text)",
          },
        },
      }}
    >
      <section className="ob-agent-dialog">
        <header>
          <small>
            {t("Agent view", "Vue de l’agent")} · {item.label}
          </small>
          <h2 id={name}>{item.spec.title}</h2>
          {item.spec.question && <p>{item.spec.question}</p>}
          <small>
            {t(
              "Never enter passwords, keys or payment details.",
              "Ne saisissez aucun mot de passe, clé ou renseignement bancaire.",
            )}
          </small>
        </header>
        {runningFrame ? (
          <ModalSlotWorkspace
            rawSlots={rawSlots}
            stageHeight={slotStageHeight}
            fallbackStageWidth={fallbackStageWidth}
            scrollBodyClassName="ob-dialog-content"
            account={account}
            tabs={liveTabs}
            pluginsLoading={pluginsLoading}
            protectedRoute={protectedRoute}
            requireConsent={alwaysRequireConsent}
            approvedKeys={approvedKeys}
            previouslyApprovedIds={previouslyApprovedIds}
            onApprove={approveOne}
            onApproveAll={approveMany}
            overlayIdRef={overlayIdRef}
            onExpandDashboard={
              embeds?.openModal
                ? (tabKey, path) => embeds.openModal({ tabKey, path })
                : undefined
            }
            onEscape={handleGuardedEscape}
            desktopPhase={embeds?.desktopPhase ?? "stopped"}
            waking={embeds?.waking ?? false}
            onWake={
              embeds
                ? () => embeds.wakeDesktop()
                : undefined
            }
            layoutSignal={error}
            fr={!en}
          >
            <DialogFrame
              html={ui.html}
              title={item.spec.title}
              draft={values}
              en={en}
              theme={dialogTheme}
              hasSlots={hasValidSlots}
              stageHeight={slotStageHeight}
              onFail={clearSlotsOnFail}
              onMessage={(op, data) => {
                if (op === "cancel") return handleGuardedEscape()
                if (op === "dashboard-slots") {
                  if (data && typeof data === "object" && !Array.isArray(data)) {
                    const rec = data as {
                      contentHeight?: unknown
                      slots?: unknown
                    }
                    const nextSlots = Array.isArray(rec.slots)
                      ? rec.slots.slice(0, 24)
                      : []
                    setRawSlots(nextSlots)
                    if (
                      nextSlots.length > 0 &&
                      typeof rec.contentHeight === "number" &&
                      Number.isFinite(rec.contentHeight)
                    ) {
                      setSlotStageHeight(
                        Math.max(180, Math.min(6000, Math.round(rec.contentHeight))),
                      )
                    }
                  }
                  return
                }
                if (op !== "draft" && op !== "submit") return
                if (ui.displayOnly) return
                if (!dialogData(data)) {
                  setError(invalid)
                  return
                }
                if (op === "draft") save(data)
                else {
                  setReview(data)
                  setError("")
                }
              }}
            />
          </ModalSlotWorkspace>
        ) : (
          <div className="ob-dialog-content">
            {ui.engine === "json" ? (
              ui.components.map((c, i) =>
                "id" in c ? (
                  <NativeField
                    key={c.id}
                    field={c}
                    value={values[c.id]}
                    change={(v) => save({ ...values, [c.id]: v })}
                  />
                ) : c.type === "heading" ? (
                  <h3 key={`heading-${c.text}-${i}`}>{c.text}</h3>
                ) : (
                  <p key={`paragraph-${c.text}-${i}`}>{c.text}</p>
                ),
              )
            ) : !started ? (
              <div>
                <p>
                  {t(
                    "This runs interactive code written by the agent. Open it only if you trust the content.",
                    "Ce contenu exécute du code écrit par l’agent. Ouvrez-le uniquement si vous lui faites confiance.",
                  )}
                </p>
                <Button
                  variant="outlined"
                  onClick={(e) => {
                    if (e.isTrusted) start(true)
                  }}
                >
                  {t("Open interactive view", "Ouvrir la vue interactive")}
                </Button>
              </div>
            ) : (
              <div>
                <h3 ref={reviewTitle} tabIndex={-1}>
                  {t(
                    "Review what will be sent",
                    "Vérifiez les données à envoyer",
                  )}
                </h3>
                <pre>{JSON.stringify(review, null, 2)}</pre>
                <Button disabled={busy} onClick={() => setReview(null)}>
                  {t("Back to view", "Retour à la vue")}
                </Button>
              </div>
            )}
          </div>
        )}
        {error && <p role="alert">{error}</p>}
        <footer>
          <Button
            disabled={busy}
            onClick={(e) => {
              if (e.isTrusted) void finish(true)
            }}
          >
            {ui.displayOnly ? t("Dismiss", "Fermer") : t("Decline", "Refuser")}
          </Button>
          <Button disabled={busy} onClick={onClose}>
            {t("Later", "Plus tard")}
          </Button>
          {!ui.displayOnly && (ui.engine === "json" || review) && (
            <Button
              variant="contained"
              disabled={busy}
              onClick={(e) => {
                if (e.isTrusted) void finish(false)
              }}
            >
              {(ui.engine === "json" && ui.submitLabel) ||
                t("Send response", "Envoyer la réponse")}
            </Button>
          )}
        </footer>
      </section>
    </AccessibleDialog>
  )
}
