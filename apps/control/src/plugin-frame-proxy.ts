/**
 * Pure, zero-dependency framing & proxy primitives shared between the
 * control-plane plugin frame proxy (`plugin-pages.ts` / `preview.ts`) and the
 * standalone desktop plugin simulator (`scripts/plugin-dev.ts`).
 *
 * IMPORTANT: Never add runtime imports from control-only modules
 * (`@open-bot/db`, `docker.ts`, `viking-projects.ts`, `env.ts`) here —
 * `images/opencode/Dockerfile`'s `plugin-dev-build` stage bundles this file
 * into `/opt/open-bot/plugin-dev.js` without the control-plane dependency tree.
 */
import { THREAD_HEADERS } from "./plugin-frame-bridge"

// Sandboxed plugin frames (capability-token iframes without allow-same-origin)
// run on an opaque origin, which breaks agent-authored pages in three ways:
// 1. localStorage/sessionStorage/document.cookie throw a SecurityError on
//    access — fixed by shadowing each denied surface with an in-memory fallback.
// 2. Every fetch/XHR/EventSource is cross-origin, so cookies are omitted by
//    default — fixed by defaulting credentials on (the frame proxy echoes the
//    origin with allow-credentials).
// 3. getUserMedia/geolocation/clipboard/MIDI need a trusted origin — fixed by
//    the media/device bridge over postMessage to the dashboard shell.
// Injected ahead of every page script in frame-rewritten HTML only. The
// data-cfasync="false" attribute opts out of Cloudflare Rocket Loader.
const FRAME_STORAGE_BASE = `function make(){var d={};return{getItem:function(k){k=String(k);return Object.prototype.hasOwnProperty.call(d,k)?d[k]:null},setItem:function(k,v){d[String(k)]=String(v)},removeItem:function(k){delete d[String(k)]},clear:function(){d={}},key:function(i){return Object.keys(d)[i]||null},get length(){return Object.keys(d).length}}}function fix(n){try{window[n].getItem("ob")}catch(e){try{Object.defineProperty(window,n,{value:make(),configurable:true})}catch(e2){}}}fix("localStorage");fix("sessionStorage");try{document.cookie}catch(e){try{Object.defineProperty(document,"cookie",{get:function(){return""},set:function(){},configurable:true})}catch(e2){}}var obBase=function(){try{return typeof document!=="undefined"&&document&&document.baseURI?new URL(document.baseURI).origin:null}catch(e){return null}};var obSame=function(u){var b=obBase();if(!b||b==="null")return true;try{var s=typeof u==="string"?u:u&&typeof u.url==="string"?u.url:String(u);return new URL(s,document.baseURI).origin===b}catch(e){return false}};var of=window.fetch;if(of){window.fetch=function(i,n){if(obSame(i)){n=n?Object.assign({},n):{};if(!n.credentials)n.credentials="include"}return of.call(this,i,n)}}var oo=XMLHttpRequest.prototype.open;if(oo){XMLHttpRequest.prototype.open=function(m,u){this._obUrl=u;return oo.apply(this,arguments)}}var os=XMLHttpRequest.prototype.send;XMLHttpRequest.prototype.send=function(){if(this._obUrl===undefined||obSame(this._obUrl))this.withCredentials=true;return os.apply(this,arguments)};var oe=window.EventSource;if(oe){var WE=function(u,c){c=c?Object.assign({},c):{};if(c.withCredentials===undefined&&obSame(u))c.withCredentials=true;return new oe(u,c)};WE.prototype=oe.prototype;window.EventSource=WE};`
function deviceShim(desktop: boolean) {
  const send = desktop ? "deskPort.postMessage(m)" : 'parent.postMessage(m,"*")'
  const listen = desktop ? "deskPort" : "window"
  return `try{var obO=null;try{obO=window.origin}catch(e9){}if(obO==="null"||(window.location&&window.location.origin==="null")||!window.isSecureContext||!navigator.mediaDevices){var mid=0,mpe={},gw={},mpend={},macc={},mtr={};var say=function(m){m.source="open-bot-frame";try{${send}}catch(e){}};var die=function(m){say({type:"media-blocked"});return Promise.reject(new DOMException(m||"device access is unavailable in this frame","NotAllowedError"))};var ask=function(c,display){if(!window.RTCPeerConnection||!window.parent||window.parent===window)return die();return new Promise(function(res,rej){var id="m"+(++mid);mpe[id]={res:res,rej:rej};say({type:"media-request",id:id,display:!!display,audio:!!(c&&c.audio),video:display?true:!!(c&&c.video)});setTimeout(function(){if(mpe[id]){delete mpe[id];say({type:"media-blocked",error:"media bridge unavailable — the dashboard tab may be stale; refresh the dashboard page"});rej(new DOMException("media bridge unavailable","NotAllowedError"))}},12000)})};var gUM=function(c){c=c||{};if(!c.audio&&!c.video)return die();return ask(c,false)};var gDM=function(c){return ask(c,true)};try{Object.defineProperty(navigator,"mediaDevices",{value:{getUserMedia:gUM,getDisplayMedia:gDM,enumerateDevices:function(){return Promise.resolve([])},addEventListener:function(){},removeEventListener:function(){},ondevicechange:null},configurable:true})}catch(e){}try{Object.defineProperty(navigator,"geolocation",{value:{getCurrentPosition:function(ok,err,o){var id="g"+(++mid);gw[id]={ok:ok,err:err,kind:"current"};say({type:"geo-request",id:id,kind:"current",opts:o||{}});setTimeout(function(){if(gw[id]){delete gw[id];err&&err({code:3,message:"location bridge unavailable"})}},12000)},watchPosition:function(ok,err,o){var id="g"+(++mid);gw[id]={ok:ok,err:err,kind:"watch"};say({type:"geo-request",id:id,kind:"watch",opts:o||{}});return id},clearWatch:function(id){if(gw[id]){delete gw[id];say({type:"geo-clear",id:id})}}},configurable:true})}catch(e){}try{Object.defineProperty(navigator,"clipboard",{value:{writeText:function(t){return new Promise(function(res,rej){var id="c"+(++mid);gw[id]={res:res,rej:rej,kind:"clip"};say({type:"clip-write",id:id,text:String(t)})})}},configurable:true})}catch(e){}try{var pq0=null;try{pq0=navigator.permissions&&navigator.permissions.query?navigator.permissions.query.bind(navigator.permissions):null}catch(e0){}var pqr=function(d){var n=d&&d.name;if(n==="microphone"||n==="camera"||n==="geolocation"||n==="display-capture"||n==="midi")return Promise.resolve({state:"prompt",status:"prompt",name:n,onchange:null});if(pq0)return pq0(d);return Promise.reject(new DOMException("permission "+n+" is unknown","NotSupportedError"))};try{Object.defineProperty(navigator,"permissions",{value:{query:pqr},configurable:true})}catch(e2){if(navigator.permissions){navigator.permissions.query=pqr}}}catch(e){}var rMA=function(c){c=c||{};if(!window.parent||window.parent===window)return die();return new Promise(function(res,rej){var id="n"+(++mid);mpend[id]={res:res,rej:rej};say({type:"midi-request",id:id,sysex:!!c.sysex});setTimeout(function(){if(mpend[id]){delete mpend[id];say({type:"media-blocked",error:"midi bridge unavailable"});rej(new DOMException("midi bridge unavailable","NotAllowedError"))}},12000)})};try{Object.defineProperty(navigator,"requestMIDIAccess",{value:rMA,configurable:true})}catch(e){}var makeAccess=function(d){var byId={},acc={sysexEnabled:!!d.sysexEnabled,onstatechange:null};var mkPort=function(sp){var port={id:sp.id,name:sp.name,manufacturer:sp.manufacturer,state:sp.state,connection:sp.connection,type:sp.type,version:sp.version,onstatechange:null};port.open=function(){port.connection="open";say({type:"midi-port",id:d.id,portId:sp.id,op:"open"});return Promise.resolve(port)};port.close=function(){port.connection="closed";say({type:"midi-port",id:d.id,portId:sp.id,op:"close"});return Promise.resolve(port)};if(sp.type==="output"){port.send=function(data,ts){var arr=[];for(var i=0;i<data.length;i++)arr.push(data[i]&255);var m={type:"midi-send",id:d.id,portId:sp.id,data:arr};if(typeof ts==="number")m.timestamp=ts;say(m)}}else{Object.defineProperty(port,"onmidimessage",{get:function(){return port._h||null},set:function(fn){port._h=fn||null;say({type:fn?"midi-listen":"midi-unlisten",id:d.id,portId:sp.id})},configurable:true})}byId[sp.id]=port;return port};var mkMap=function(list){var m=new Map();(list||[]).forEach(function(sp){m.set(sp.id,mkPort(sp))});return m};acc.inputs=mkMap(d.inputs);acc.outputs=mkMap(d.outputs);acc._on=function(msg){if(msg.type==="midi-message"){var inp=acc.inputs.get(msg.portId);if(inp&&inp._h)inp._h({data:new Uint8Array(msg.data||[]),timeStamp:msg.ts||0,target:inp});return}if(msg.type==="midi-state"){var keep={},lists={input:msg.inputs||[],output:msg.outputs||[]};["input","output"].forEach(function(k){var map=k==="input"?acc.inputs:acc.outputs;lists[k].forEach(function(sp){keep[k+sp.id]=1;var pt=byId[sp.id];if(pt){pt.name=sp.name;pt.manufacturer=sp.manufacturer;pt.state=sp.state;pt.connection=sp.connection;pt.version=sp.version}else{pt=mkPort(sp);byId[sp.id]=pt;map.set(sp.id,pt)}});var gone=[];map.forEach(function(pt,id){if(!keep[k+id])gone.push(id)});gone.forEach(function(id){map.delete(id)})});var ch=msg.changed&&byId[msg.changed.id];if(ch&&ch.onstatechange)ch.onstatechange({target:ch});if(acc.onstatechange)acc.onstatechange({target:acc,port:ch})}};macc[d.id]=acc;return acc};${listen}.addEventListener("message",function(ev){var d=ev.data;if(${desktop ? "" : "ev.source!==parent||"}!d||d.source!=="open-bot-shell"||!d.id)return;var p=mpe[d.id];if(d.type==="media-denied"){if(p){delete mpe[d.id];p.rej(new DOMException(d.error||"user denied","NotAllowedError"))}return}if(d.type==="media-offer"&&p){delete mpe[d.id];var pc=new RTCPeerConnection();pc.ontrack=function(e){(mtr[d.id]||(mtr[d.id]=[])).push(e.track);var st=(e.streams&&e.streams[0])||new MediaStream([e.track]);st.getTracks().forEach(function(t){var os2=t.stop.bind(t);t.stop=function(){say({type:"media-release",id:d.id});os2()};t.addEventListener("ended",function(){say({type:"media-release",id:d.id})})});p.res(st)};pc.setRemoteDescription({type:"offer",sdp:d.sdp}).then(function(){return pc.createAnswer()}).then(function(a){return pc.setLocalDescription(a)}).then(function(){var done=false;var fin=function(){if(done)return;done=true;if(pc.localDescription)say({type:"media-answer",id:d.id,sdp:pc.localDescription.sdp})};if(pc.iceGatheringState==="complete"){fin();return}pc.addEventListener("icegatheringstatechange",function(){if(pc.iceGatheringState==="complete")fin()});setTimeout(fin,3000)}).catch(function(e){p.rej(new DOMException("media bridge failed: "+((e&&e.message)||e||"answer failed"),"NotAllowedError"));try{pc.close()}catch(e2){}});return}if(d.type==="media-track-state"){var arr=mtr[d.id];(d.tracks||[]).forEach(function(s2,i){var t=arr&&arr[i];if(!t)return;try{Object.defineProperty(t,"muted",{get:function(){return!!s2.muted},configurable:true})}catch(e3){}});return}
var q=mpend[d.id];if(d.type==="midi-access"&&q){delete mpend[d.id];q.res(makeAccess(d));return}if(d.type==="midi-denied"&&q){delete mpend[d.id];q.rej(new DOMException(d.error||"user denied","NotAllowedError"));return}var a2=macc[d.id];if(a2&&(d.type==="midi-message"||d.type==="midi-state")){a2._on(d);return}var w=gw[d.id];if(!w)return;if(d.type==="geo-response"){if(d.err){w.err&&w.err(d.err)}else{w.ok&&w.ok(d.pos)}if(w.kind==="current"){delete gw[d.id]}return}if(d.type==="clip-result"){delete gw[d.id];if(d.err){w.rej&&w.rej(new DOMException(d.err,"NotAllowedError"))}else{w.res&&w.res()}return}})}}catch(e){}`
}

export const DESKTOP_DEVICE_SHIM = deviceShim(true)
const FRAME_DEVICE_SHIM = deviceShim(false)
// Embedded plugin apps run inside another plugin's iframe, where window.parent
// is untrusted: keep opaque-origin storage/cookie/credential shims, but NEVER
// expose the parent.postMessage clipboard/media/geolocation/MIDI bridge.
export const FRAME_STORAGE_SHIM_EMBEDDED = `<script data-cfasync="false">(function(){${FRAME_STORAGE_BASE}})()</script>`
export const FRAME_STORAGE_SHIM = `<script data-cfasync="false">(function(){${FRAME_STORAGE_BASE}${FRAME_DEVICE_SHIM}})()</script>`

const LARGE_REWRITE_THRESHOLD = 4 * 1024 * 1024
const MAX_CONCURRENT_LARGE_REWRITES = 2
let activeLargeRewrites = 0
const largeRewriteQueue: (() => void)[] = []

async function acquireLargeRewriteSlot(): Promise<void> {
  while (activeLargeRewrites >= MAX_CONCURRENT_LARGE_REWRITES) {
    await new Promise<void>((resolve) => largeRewriteQueue.push(resolve))
  }
  activeLargeRewrites += 1
}

function releaseLargeRewriteSlot(): void {
  activeLargeRewrites = Math.max(0, activeLargeRewrites - 1)
  largeRewriteQueue.shift()?.()
}

export function rewritePreviewCss(css: string, prefix: string): string {
  const base = prefix.endsWith("/") ? prefix : `${prefix}/`
  return (
    css
      .replace(/url\(\s*(['"]?)\/(?!\/)/g, `url($1${base}`)
      // @import resolves against the stylesheet's own URL, so the document's
      // <base> never applies — root-absolute imports must be rewritten too.
      .replace(/@import\s+(['"])\/(?!\/)/g, `@import $1${base}`)
  )
}

function isLocalFrameUrl(url: string, base: string): boolean {
  const trimmed = url.trim()
  if (!trimmed || trimmed.startsWith("//")) return false
  if (trimmed.startsWith(base)) return true
  if (trimmed.startsWith("/")) return false
  return !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)
}

// Bun --hot HTML imports emit `<script type="module" crossorigin src="/chunk-...">`
// and `<link rel="stylesheet" crossorigin href="/chunk-...">`. Inside an
// opaque-origin iframe behind edge SSO (Cloudflare Access), anonymous CORS
// requests omit cookies and fail with a 302 login challenge. Promote local
// frame asset tags to `crossorigin="use-credentials"` while leaving external
// CDN tags untouched (third-party `ACAO: *` rejects credentialed loads).
function rewriteLocalCrossorigin(html: string, base: string): string {
  return html.replace(
    /<(script|link)(\s[^>]*?)(\/?)>/gi,
    (tag, name: string, attrs: string, selfClose: string) => {
      const urlAttr = name.toLowerCase() === "script" ? "src" : "href"
      const urlMatch = attrs.match(
        new RegExp(`\\b${urlAttr}\\s*=\\s*(["'])([^"']*)\\1`, "i"),
      )
      if (!urlMatch?.[2] || !isLocalFrameUrl(urlMatch[2], base)) return tag
      const corsRe = /\bcrossorigin(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/i
      const corsMatch = attrs.match(corsRe)
      if (corsMatch) {
        const val = (corsMatch[1] ?? corsMatch[2] ?? corsMatch[3] ?? "")
          .trim()
          .toLowerCase()
        if (val === "use-credentials") return tag
        const nextAttrs = attrs.replace(corsRe, 'crossorigin="use-credentials"')
        return `<${name}${nextAttrs}${selfClose}>`
      }
      if (
        name.toLowerCase() === "script" &&
        /\btype\s*=\s*(?:"module"|'module'|module(?=\s|$))/i.test(attrs)
      ) {
        return `<${name}${attrs} crossorigin="use-credentials"${selfClose}>`
      }
      return tag
    },
  )
}

export function rewritePreviewHtml(
  html: string,
  prefix: string,
  storageShim: boolean | "embedded" | "desktop" = false,
  // More to run ahead of the page's own scripts, after the storage shim
  // (a plugin frame's `window.openbot` bridge).
  extraHead = "",
  documentRelative = false,
): string {
  const base = prefix.endsWith("/") ? prefix : `${prefix}/`
  const head =
    (storageShim === "embedded" || storageShim === "desktop"
      ? FRAME_STORAGE_SHIM_EMBEDDED
      : storageShim
        ? FRAME_STORAGE_SHIM
        : "") + extraHead
  let out = html
  if (out.includes("=/") || out.includes('="/') || out.includes("='/")) {
    out = out.replace(
      /\b(href|src|action|poster|srcset)=(["'])\/(?!\/)/gi,
      `$1=$2${base}`,
    )
  }
  if (/<style\b/i.test(out)) {
    out = out.replace(
      /(<style[^>]*>)([\s\S]*?)(<\/style>)/gi,
      (_match, open: string, css: string, close: string) =>
        open + rewritePreviewCss(css, base) + close,
    )
  }
  if (/<script\b/i.test(out)) {
    out = out.replace(/<script(\s[^>]*)?>/gi, (tag, attrs: string | undefined) =>
      attrs && /\bdata-cfasync=/i.test(attrs)
        ? tag
        : `<script data-cfasync="false"${attrs ?? ""}>`,
    )
  }
  if (storageShim) {
    out = rewriteLocalCrossorigin(out, base)
  }
  if (documentRelative || /<base\s/i.test(out)) return `${head}${out}`
  if (/<head[^>]*>/i.test(out)) {
    return out.replace(
      /<head[^>]*>/i,
      (tag) => `${tag}${head}<base href="${base}">`,
    )
  }
  return `${head}<base href="${base}">${out}`
}

export function sanitizePluginRest(raw: string | undefined): string | null {
  let rest = raw && raw !== "/" ? raw : "/"
  for (let pass = 0; pass < 4; pass++) {
    if (!rest.includes("%")) break
    try {
      const next = decodeURIComponent(rest)
      if (next === rest) break
      rest = next
    } catch {
      return null
    }
  }
  if (
    // biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting them is the point
    /[\u0000-\u001f\u007f]/.test(rest) ||
    rest.includes("\\") ||
    rest.includes("..") ||
    !rest.startsWith("/") ||
    rest.startsWith("//")
  ) {
    return null
  }
  return rest
}

export function parsePageFramePath(
  pathname: string,
): { token: string; rest: string } | null {
  const match = pathname.match(
    /^\/api\/pages\/_frame\/([A-Za-z0-9_-]{43,})(\/.*)?$/,
  )
  if (!match?.[1]) return null
  const rest = sanitizePluginRest(match[2])
  if (rest === null) return null
  return { token: match[1], rest }
}

export function stripFrameRequestHeaders(
  headers: Headers,
  token: string,
  language?: string,
  ownerToken?: string,
  contextId?: string,
): Headers {
  const out = new Headers(headers)
  out.delete("host")
  out.delete("accept-encoding")
  out.delete("cookie")
  out.delete("authorization")
  out.delete("x-open-bot-middleware")
  out.delete("x-open-bot-webhook-secret")
  out.set("x-open-bot-page-token", token)
  if (ownerToken) out.set("x-open-bot-owner-token", ownerToken)
  else out.delete("x-open-bot-owner-token")
  if (contextId) out.set("x-open-bot-context", contextId)
  else out.delete("x-open-bot-context")
  for (const name of THREAD_HEADERS) out.delete(name)
  if (language) out.set("x-open-bot-language", language)
  else out.delete("x-open-bot-language")
  out.set("cache-control", "no-cache")
  out.set("referrer-policy", "no-referrer")
  return out
}

export const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

export function rewritePageRedirectLocation(
  location: string | null,
  prefix: string,
): string | null {
  if (!location) return null
  if (!location.startsWith("/") || location.startsWith("//")) return null
  const base = prefix.endsWith("/") ? prefix : `${prefix}/`
  if (location === prefix || location.startsWith(base)) return null
  return `${base}${location.slice(1)}`
}

const MAX_REWRITE_BYTES = 32 * 1024 * 1024
const HEADER_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const BLOCKED_CORS_HEADERS = new Set([
  "authorization",
  "cookie",
  "x-open-bot-page-token",
  "x-open-bot-owner-token",
  "x-open-bot-webhook-secret",
])
const isNullBodyStatus = (status: number) =>
  status < 200 || status === 204 || status === 205 || status === 304

export function sanitizeCorsRequestHeaders(raw: string | null): string | null {
  if (!raw || raw.length > 512) return null
  const out: string[] = []
  const seen = new Set<string>()
  for (const part of raw.split(",")) {
    const name = part.trim()
    if (!name || !HEADER_TOKEN_RE.test(name)) return null
    const lower = name.toLowerCase()
    if (BLOCKED_CORS_HEADERS.has(lower) || seen.has(lower)) continue
    seen.add(lower)
    out.push(name)
  }
  return out.length > 0 ? out.join(", ") : null
}

function appendVary(headers: Headers, ...tokens: string[]) {
  const existing = (headers.get("vary") ?? "")
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
  const seen = new Set(existing.map((part) => part.toLowerCase()))
  for (const token of tokens) {
    const lower = token.toLowerCase()
    if (seen.has(lower)) continue
    seen.add(lower)
    existing.push(token)
  }
  if (existing.length > 0) headers.set("vary", existing.join(", "))
}

export function stripDirectPageHeaders(response: Response): Response {
  const headers = new Headers(response.headers)
  let changed = false
  for (const name of [...headers.keys()]) {
    const lower = name.toLowerCase()
    if (lower.startsWith("access-control-") || lower === "set-cookie") {
      headers.delete(name)
      changed = true
    }
  }
  if (headers.has("content-encoding")) {
    // Bun's fetch transparently decompresses upstream bodies while preserving
    // content-encoding/content-length headers; drop both before re-wrapping.
    headers.delete("content-encoding")
    headers.delete("content-length")
    changed = true
  }
  if (!changed) return response
  return new Response(
    isNullBodyStatus(response.status) ? null : response.body,
    {
      status: response.status,
      statusText: response.statusText,
      headers,
    },
  )
}

// Cache policy of a public /hooks answer. The surface sits on the dashboard
// origin, behind whatever proxy puts the instance on the internet, and that
// proxy must never store one: an opaque 404 answered before a reinstall
// would be replayed after it (#416, #417), a signed download would keep
// being served past its expiry, and a cold start's first answer would stand
// in for the plugin's (#403). The plugin's own Cache-Control is the
// plugin's to set on a success — on any other status it is replaced, since
// a redirect or an error stored for its stated lifetime outlives the fact
// it described. The body is passed through untouched: streams, SSE and
// downloads keep flowing.
const PUBLIC_HOOKS_NO_STORE = "no-store"

export function applyPublicHooksCachePolicy(response: Response): Response {
  const headers = new Headers(response.headers)
  const pluginPolicy = headers.get("cache-control")
  const success = response.status >= 200 && response.status < 300
  headers.set(
    "cache-control",
    success && pluginPolicy
      ? pluginPolicy
      : pluginPolicy
        ? PUBLIC_HOOKS_NO_STORE
        : `private, ${PUBLIC_HOOKS_NO_STORE}`,
  )
  return new Response(
    isNullBodyStatus(response.status) ? null : response.body,
    {
      status: response.status,
      statusText: response.statusText,
      headers,
    },
  )
}

async function readBoundedBytes(
  upstream: Response,
  limit: number,
  onLargeThreshold?: () => Promise<void>,
): Promise<
  | { exceeded: false; bytes: Uint8Array }
  | { exceeded: true; stream: ReadableStream<Uint8Array> }
> {
  if (!upstream.body) {
    return { exceeded: false, bytes: new Uint8Array(0) }
  }
  const reader = upstream.body.getReader()
  const chunks: Array<Uint8Array | undefined> = []
  let total = 0
  let handedOff = false
  let crossedLarge = false
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      chunks.push(value)
      total += value.byteLength
      if (!crossedLarge && total > LARGE_REWRITE_THRESHOLD && onLargeThreshold) {
        crossedLarge = true
        await onLargeThreshold()
      }
      if (total > limit) {
        let index = 0
        handedOff = true
        const stream = new ReadableStream<Uint8Array>({
          async pull(controller) {
            while (index < chunks.length) {
              const chunk = chunks[index]
              chunks[index] = undefined
              index += 1
              if (index === chunks.length) chunks.length = 0
              if (chunk) {
                controller.enqueue(chunk)
                return
              }
            }
            try {
              while (true) {
                const next = await reader.read()
                if (next.done) {
                  reader.releaseLock()
                  controller.close()
                  return
                }
                if (next.value && next.value.byteLength > 0) {
                  controller.enqueue(next.value)
                  return
                }
              }
            } catch (error) {
              reader.releaseLock()
              throw error
            }
          },
          cancel(reason) {
            chunks.length = 0
            return reader.cancel(reason)
          },
        })
        return { exceeded: true, stream }
      }
    }
  } finally {
    if (!handedOff) reader.releaseLock()
  }
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    if (!chunk) continue
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return { exceeded: false, bytes }
}

export async function rewritePageBody(
  upstream: Response,
  prefix: string,
  storageShim: boolean | "embedded" | "desktop" = false,
  extraHead = "",
  documentRelative = false,
): Promise<Response> {
  const rewrittenLocation = REDIRECT_STATUSES.has(upstream.status)
    ? rewritePageRedirectLocation(upstream.headers.get("location"), prefix)
    : null
  const noBody = isNullBodyStatus(upstream.status)
  const type = upstream.headers.get("content-type") ?? ""
  const html = !noBody && type.includes("text/html")
  const css = !noBody && type.includes("text/css")
  if (!html && !css) {
    const hasEncoding = upstream.headers.has("content-encoding")
    const needsHeaderClean =
      Boolean(rewrittenLocation) ||
      hasEncoding ||
      upstream.headers.has("x-frame-options") ||
      upstream.headers.has("set-cookie")
    if (!needsHeaderClean) return upstream
    const headers = new Headers(upstream.headers)
    if (rewrittenLocation) headers.set("location", rewrittenLocation)
    if (hasEncoding) {
      headers.delete("content-encoding")
      headers.delete("content-length")
    }
    headers.delete("x-frame-options")
    headers.delete("set-cookie")
    return new Response(noBody ? null : upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers,
    })
  }
  const declaredLength = Number(upstream.headers.get("content-length") ?? "")
  if (Number.isFinite(declaredLength) && declaredLength > MAX_REWRITE_BYTES) {
    const headers = new Headers(upstream.headers)
    if (rewrittenLocation) headers.set("location", rewrittenLocation)
    headers.delete("content-length")
    headers.delete("content-encoding")
    headers.delete("x-frame-options")
    headers.delete("set-cookie")
    return new Response(upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers,
    })
  }
  // 32 MiB: standalone UI bundles (bun build --compile --target=browser) inline
  // every asset as base64, so text/html can legitimately be large; bound
  // concurrent >4 MiB buffering + decode + rewrite work to at most 2 at once
  // and stream past the 32 MiB cap without buffering.
  let holdsLargeSlot = false
  const ensureLargeSlot = async () => {
    if (holdsLargeSlot) return
    await acquireLargeRewriteSlot()
    holdsLargeSlot = true
  }
  try {
    if (
      Number.isFinite(declaredLength) &&
      declaredLength > LARGE_REWRITE_THRESHOLD
    ) {
      await ensureLargeSlot()
    }
    const read = await readBoundedBytes(
      upstream,
      MAX_REWRITE_BYTES,
      ensureLargeSlot,
    )
    if (read.exceeded) {
      const headers = new Headers(upstream.headers)
      if (rewrittenLocation) headers.set("location", rewrittenLocation)
      headers.delete("content-length")
      headers.delete("content-encoding")
      headers.delete("x-frame-options")
      headers.delete("set-cookie")
      return new Response(read.stream, {
        status: upstream.status,
        statusText: upstream.statusText,
        headers,
      })
    }
    const text = new TextDecoder().decode(read.bytes)
    const body = html
      ? rewritePreviewHtml(
          text,
          prefix,
          storageShim,
          extraHead,
          documentRelative,
        )
      : rewritePreviewCss(text, prefix)
    const headers = new Headers(upstream.headers)
    if (rewrittenLocation) headers.set("location", rewrittenLocation)
    headers.delete("content-length")
    headers.delete("content-encoding")
    headers.delete("access-control-allow-private-network")
    headers.delete("x-frame-options")
    headers.delete("set-cookie")
    if (html && !headers.get("content-type")?.includes("charset")) {
      headers.set("content-type", "text/html; charset=utf-8")
    }
    return new Response(body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers,
    })
  } finally {
    if (holdsLargeSlot) releaseLargeRewriteSlot()
  }
}

function applyCredentialedFrameCors(
  req: Request,
  response: Response,
  extraHeaders?: Record<string, string>,
): Response {
  const headers = new Headers(response.headers)
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) headers.set(k, v)
  }
  const rawOrigin = req.headers.get("origin")?.trim()
  // Never emit ACAO: * alongside Access-Control-Allow-Credentials: true.
  headers.set(
    "access-control-allow-origin",
    rawOrigin && rawOrigin !== "*" ? rawOrigin : "null",
  )
  headers.set("access-control-allow-credentials", "true")
  headers.set(
    "access-control-allow-methods",
    "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  )
  const asked =
    req.method === "OPTIONS"
      ? sanitizeCorsRequestHeaders(
          req.headers.get("access-control-request-headers"),
        )
      : null
  if (asked) headers.set("access-control-allow-headers", asked)
  else headers.delete("access-control-allow-headers")
  appendVary(headers, "Origin", "Access-Control-Request-Headers")
  headers.delete("access-control-allow-private-network")
  headers.delete("x-frame-options")
  headers.delete("set-cookie")
  return new Response(
    isNullBodyStatus(response.status) ? null : response.body,
    {
      status: response.status,
      statusText: response.statusText,
      headers,
    },
  )
}

export function pageFrameCors(
  req: Request,
  response: Response,
  buildId = "none",
): Response {
  return applyCredentialedFrameCors(req, response, {
    "x-open-bot-build": buildId,
  })
}

export function forwardableCloseCode(
  code: number | undefined,
): number | undefined {
  if (code === undefined) return undefined
  if (
    (code >= 1000 &&
      code <= 1014 &&
      code !== 1004 &&
      code !== 1005 &&
      code !== 1006) ||
    (code >= 3000 && code <= 4999)
  ) {
    return code
  }
  return undefined
}

// ---------------------------------------------------------------------------
// Chat-embed preview framing primitives (shared with `preview.ts` and
// `scripts/preview-frame.ts`)
// ---------------------------------------------------------------------------

export const PREVIEW_HTML_LIMIT = MAX_REWRITE_BYTES
export const FRAME_ANSWER_HEADER = "x-open-bot-frame"

export function parsePreviewFramePath(
  pathname: string,
): { token: string; rest: string; raw: string } | null {
  const match = pathname.match(
    /^\/api\/preview\/frame\/([A-Za-z0-9_-]{43,})(\/.*)?$/,
  )
  if (!match?.[1]) return null
  const raw = match[2] && match[2] !== "/" ? match[2] : "/"
  let rest = raw
  if (rest.includes("\0") || rest.includes("\\") || rest.includes(".."))
    return null
  try {
    rest = decodeURIComponent(rest)
  } catch {
    return null
  }
  if (
    !rest.startsWith("/") ||
    rest.startsWith("//") ||
    rest.includes("\\") ||
    // biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting them is the point
    /[\u0000-\u001f\u007f]/.test(rest) ||
    rest.includes("..")
  )
    return null
  return { token: match[1], rest, raw }
}

export function framePathLeavesOrigin(rest: string, search: string): boolean {
  try {
    return (
      new URL(`${rest}${search}`, "http://frame.invalid").origin !==
      "http://frame.invalid"
    )
  } catch {
    return true
  }
}

export function previewFrameUrl(token: string) {
  return `/api/preview/frame/${token}/`
}

export function stripPreviewRequestHeaders(
  headers: Headers,
  auth?: { page: string; owner: string } | null,
  language?: string,
): Headers {
  const out = new Headers(headers)
  out.delete("host")
  out.delete("accept-encoding")
  out.delete("cookie")
  out.delete("authorization")
  out.delete("x-open-bot-page-token")
  out.delete("x-open-bot-owner-token")
  if (auth) {
    out.set("x-open-bot-page-token", auth.page)
    out.set("x-open-bot-owner-token", auth.owner)
  }
  if (language) out.set("x-open-bot-language", language)
  else out.delete("x-open-bot-language")
  return out
}

export function stripPreviewResponseHeaders(
  headers: Headers,
  rewrittenLocation?: string | null,
): Headers {
  const out = new Headers(headers)
  if (rewrittenLocation) out.set("location", rewrittenLocation)
  out.delete("content-encoding")
  out.delete("content-length")
  out.delete("x-frame-options")
  out.delete("set-cookie")
  out.delete(FRAME_ANSWER_HEADER)
  out.delete("x-open-bot-preview-state")
  out.set("cache-control", "no-cache")
  out.set("referrer-policy", "no-referrer")
  return out
}

export async function rewritePreviewBody(
  upstream: Response,
  prefix: string,
): Promise<Response> {
  const rewrittenLocation = REDIRECT_STATUSES.has(upstream.status)
    ? rewritePageRedirectLocation(upstream.headers.get("location"), prefix)
    : null
  if (isNullBodyStatus(upstream.status)) {
    return new Response(null, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: stripPreviewResponseHeaders(upstream.headers, rewrittenLocation),
    })
  }
  const type = upstream.headers.get("content-type") ?? ""
  const html = type.includes("text/html")
  const css = type.includes("text/css")
  if (!html && !css) {
    return new Response(upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: stripPreviewResponseHeaders(upstream.headers, rewrittenLocation),
    })
  }
  const declaredLength = Number(upstream.headers.get("content-length") ?? "")
  if (Number.isFinite(declaredLength) && declaredLength > PREVIEW_HTML_LIMIT) {
    return new Response(upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: stripPreviewResponseHeaders(upstream.headers, rewrittenLocation),
    })
  }
  let holdsLargeSlot = false
  const ensureLargeSlot = async () => {
    if (holdsLargeSlot) return
    await acquireLargeRewriteSlot()
    holdsLargeSlot = true
  }
  try {
    if (
      Number.isFinite(declaredLength) &&
      declaredLength > LARGE_REWRITE_THRESHOLD
    ) {
      await ensureLargeSlot()
    }
    const read = await readBoundedBytes(
      upstream,
      PREVIEW_HTML_LIMIT,
      ensureLargeSlot,
    )
    if (read.exceeded) {
      return new Response(read.stream, {
        status: upstream.status,
        statusText: upstream.statusText,
        headers: stripPreviewResponseHeaders(
          upstream.headers,
          rewrittenLocation,
        ),
      })
    }
    const text = new TextDecoder().decode(read.bytes)
    const body = html
      ? rewritePreviewHtml(text, prefix, true)
      : rewritePreviewCss(text, prefix)
    const headers = stripPreviewResponseHeaders(
      upstream.headers,
      rewrittenLocation,
    )
    if (html && !headers.get("content-type")?.includes("charset")) {
      headers.set("content-type", "text/html; charset=utf-8")
    }
    return new Response(body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers,
    })
  } finally {
    if (holdsLargeSlot) releaseLargeRewriteSlot()
  }
}

export function previewFrameCors(req: Request, response: Response): Response {
  return applyCredentialedFrameCors(req, response)
}
