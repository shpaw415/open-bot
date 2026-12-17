import type { Db, User } from "@open-bot/db"
import { resolveDesktopDaemon } from "./desktop-daemon"
import { endpoint, opencodeExec } from "./docker"
import { HttpError } from "./http-error"
import { resolveRootSession, screenSessionId } from "./screens"

export const PREVIEW_PORT_MIN = 4700
export const PREVIEW_PORT_MAX = 4719
export const PREVIEW_TTL_MS = 10 * 60 * 1000
export const PREVIEW_HTML_LIMIT = 2_000_000
// Connect plus response headers, per proxied request. Cleared once the
// headers arrive, so a streamed body (SSE, a slow download) is never cut.
export const PREVIEW_UPSTREAM_TIMEOUT_MS = 30_000
// How long a frame navigation waits for a sleeping desktop to come back.
// The wake itself is the shared idempotent start and keeps running past
// this; the request answers "waking, retry" instead of holding the edge.
export const PREVIEW_WAKE_WAIT_MS = 20_000
// A failed or unfinished wake is not retried more often than this per user.
export const PREVIEW_WAKE_COOLDOWN_MS = 60_000
// The preview servers stop with the desktop while the registry survives, so
// an unreachable port earns one automatic `ob-preview up` per session per
// window; a preview that stays down under a running desktop is the agent's
// to restart, and must not be re-run on every frame request.
export const PREVIEW_REVIVE_COOLDOWN_MS = 60_000
// A relaunch that served gives the window back ten seconds after it served —
// not at once, so a server that answers one request and dies is not
// relaunched per request.
export const PREVIEW_REVIVE_REGAP_MS = 10_000
const WAKE_RETRY_SECONDS = 10
const UPSTREAM_ALIVE_TIMEOUT_MS = 1_500
// The restart exec is bounded like the request that waits on it.
const PREVIEW_RESTART_TIMEOUT_MS = 60_000

const PORT_CACHE_MS = 5_000
// A missing registration is remembered too, briefly: an open page keeps
// asking while its desktop sleeps, and each ask must not be an exec. Every
// path that may wake or wait re-reads the registry uncached.
const PORT_CACHE_NULL_MS = 2_000

export const PREVIEW_REPLY =
  "To show a page, a site design, or a small web app, load the preview skill and run ob-preview with this thread's screen id. Use that dev server so edits hot-reload. End the reply with ![short title](open-bot://preview). The chat embeds the page. Do not paste the HTML as the only deliverable."

type Grant = {
  userId: string
  sessionId: string
  expiresAt: number
}

export type UpgradeServer = {
  // Bun's server: drops the listener idle timeout for one request. A
  // frame request that wakes a desktop holds open for its whole boot.
  timeout?(req: Request, seconds: number): void
  upgrade(
    req: Request,
    options: {
      data: {
        kind: "proxy"
        previewHeaders?: Record<string, string>
        upstreamHeaders?: Record<string, string>
        target: string
        upstream: WebSocket | null
        queue: (string | Buffer)[]
        queueBytes?: number
        onOpen?: (close: (code?: number, reason?: string) => void) => boolean | void
        onActivity?: () => boolean | void
        onClose?: () => void
      }
    },
  ): boolean
}

const grants = new Map<string, Grant>()
const portCache = new Map<string, { port: number | null; at: number }>()
const previewAuth = new Map<
  string,
  { port: number; page: string; owner: string }
>()
// One in-flight restart per session: a page load fires many frame requests
// at once, and two concurrent `ob-preview up` runs race on one registry.
const restarts = new Map<string, Promise<number | null>>()
// The last wake per user that did not finish cleanly, and the last automatic
// preview relaunch per session: both bound how often a failing path retries.
type WakeOutcome = "failed" | "timeout"
const lastWake = new Map<
  string,
  { at: number; outcome: WakeOutcome; error?: unknown }
>()
const wakeJobs = new Map<string, Promise<WakeResult>>()
const reviveWindows = new Map<string, { at: number; served: boolean }>()
// An answer that is not "up" is kept a few seconds, as it was given: an
// open page keeps asking while its desktop sleeps or boots, and each ask
// must not be a docker call.
const AWAKE_MEMO_MS = 5_000
const awakeMemo = new Map<string, { at: number; phase: DesktopPhase }>()

// Whether the session may rerun its registration: never inside the window
// of a relaunch that did not serve, and not right behind one that did.
function reviveAllowed(key: string) {
  const window = reviveWindows.get(key)
  if (!window) return true
  return (
    Date.now() - window.at >=
    (window.served ? PREVIEW_REVIVE_REGAP_MS : PREVIEW_REVIVE_COOLDOWN_MS)
  )
}

// The relaunch did what it is for — the port answered — so the session's
// window is its own again a moment later: a desktop that sleeps once more
// under the page gets a relaunch for that sleep, not a refusal left over.
function reviveServed(key: string) {
  if (!reviveWindows.has(key)) return
  // Counted from the moment it served, not from its launch: a slow entry
  // must not give the window back the moment it first answers.
  reviveWindows.set(key, { at: Date.now(), served: true })
}

export function previewRegistryPath(sessionId: string) {
  return `/home/agent/.open-bot/preview/${sessionId}`
}

export function previewPortAllowed(port: number) {
  return (
    Number.isInteger(port) &&
    port >= PREVIEW_PORT_MIN &&
    port <= PREVIEW_PORT_MAX
  )
}

// Roots the preview proxy may serve: the agent's workspace and the plugin dev
// checkouts. Both are agent-writable already, so the capability token in the
// frame URL stays the real gate; this keeps a rogue registry file from
// pointing the proxy anywhere it likes.
export function previewRootAllowed(root: string) {
  if (root.includes("\0") || root.includes("..")) return false
  return (
    root === "/home/agent/workspace" ||
    root.startsWith("/home/agent/workspace/") ||
    root === "/home/agent/plugins-create" ||
    root.startsWith("/home/agent/plugins-create/")
  )
}

export function parsePreviewRegistry(
  text: string,
): { port: number; root: string } | null {
  const [portRaw, rootRaw] = text.split("\n")
  const port = Number(portRaw?.trim())
  if (!previewPortAllowed(port)) return null
  const root = rootRaw?.trim() ?? ""
  if (!previewRootAllowed(root)) return null
  return { port, root }
}

export type PreviewRegistry = {
  auth?: { page: string; owner: string }
  port: number
  root: string
  kind: "dir" | "entry"
  // The entry file for an entry preview, null for a directory preview or
  // any registration that does not name a usable one.
  entry: string | null
}

// Five legacy lines, then optional per-launch plugin preview credentials.
export function parsePreviewRegistryFull(text: string): PreviewRegistry | null {
  const basic = parsePreviewRegistry(text)
  if (!basic) return null
  const [, , , kindRaw, entryRaw, page, owner] = text.split("\n")
  const kind = kindRaw?.trim()
  const entry = entryRaw?.trim() ?? ""
  // Only a well-formed entry registration names an entry; anything else
  // restarts as a directory preview of the root (the script re-validates
  // both against the allowed roots before it runs anything).
  const named =
    kind === "entry" &&
    entry.startsWith("/") &&
    !entry.includes("\0") &&
    previewRootAllowed(entry) &&
    entry.slice(0, entry.lastIndexOf("/")) === basic.root
  return {
    ...basic,
    ...(named &&
    entry.startsWith("/home/agent/plugins-create/") &&
    page &&
    owner &&
    page !== owner &&
    [page, owner].every((v) => /^[a-f0-9-]{36}$/.test(v))
      ? { auth: { page, owner } }
      : {}),
    kind: named ? "entry" : "dir",
    entry: named ? entry : null,
  }
}

export function parsePreviewFramePath(
  pathname: string,
): { token: string; rest: string; raw: string } | null {
  const match = pathname.match(
    /^\/api\/preview\/frame\/([A-Za-z0-9_-]{43,})(\/.*)?$/,
  )
  if (!match?.[1]) return null
  // `raw` is the path as it was spelled — exactly what the preview is
  // asked for. `rest` is the same decoded once: what every wall below
  // judges, since a URL parser strips TAB/CR/LF and resolves `\` and `..`
  // behind whatever the spelling hid.
  const raw = match[2] && match[2] !== "/" ? match[2] : "/"
  let rest = raw
  if (rest.includes("\0") || rest.includes("\\") || rest.includes(".."))
    return null
  try {
    rest = decodeURIComponent(rest)
  } catch {
    return null
  }
  // Judged again once decoded: `%5C` is a backslash, `%2F%2Fhost` a
  // protocol-relative URL, and a TAB, CR or LF is dropped by every URL
  // parser — `/%09/host` resolves exactly like `//host` — which, resolved against the desktop's address,
  // would have left the registered desktop for any host the control plane
  // reaches.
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

// Where the path is used it is judged once more, for the request as for the
// socket: whatever the parse let through, the resolved path has to stay on
// the frame's own origin.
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

// Sandboxed plugin frames (capability-token iframes without allow-same-origin)
// run on an opaque origin, which breaks agent-authored pages in two ways:
// 1. localStorage/sessionStorage/document.cookie throw a SecurityError on
//    access — the page dies at the first storage read and never wires its
//    fetches. Fixed by shadowing each denied surface with an in-memory
//    fallback (per-load, no persistence — graceful degradation).
// 2. Every fetch/XHR/EventSource is cross-origin, so cookies are omitted by
//    default — edge SSO (Cloudflare Access) then answers with a 302 challenge
//    and the browser reports a CORS error while the page itself rendered fine.
//    Fixed by defaulting credentials on (the frame proxy echoes the origin
//    with allow-credentials; its responses carry no secrets the page doesn't
//    already own — the frame token is the gate).
// 3. getUserMedia needs a trusted origin, and an opaque origin never has
//    one — NOT even on an https dashboard, where the sandboxed frame is a
//    secure context (it inherits the parent's) yet its native getUserMedia
//    still rejects with SecurityError "Invalid security origin". The guard
//    below therefore bridges whenever the document origin is opaque —
//    window.origin === "null" (Chrome reports the URL origin on
//    location.origin even for sandboxed frames) — not just when
//    isSecureContext is false. Fixed by a media bridge: the shim defines
//    mediaDevices/geolocation/
//    clipboard/requestMIDIAccess stubs that ask the shell (postMessage); the
//    shell captures with its own (trusted) origin and relays live mic/camera/
//    screen tracks over an in-page WebRTC loopback, location fixes, MIDI
//    messages (listen/send/state per port) and clipboard writes as plain
//    messages — the frame gets real results without ever being a secure
//    context. Frames on a dedicated pages origin (secure context) keep the
//    browser's native flow instead. Chrome also answers permissions.query
//    for microphone/camera with "denied" on an opaque origin without ever
//    prompting — pages that pre-check permissions then refuse to call
//    getUserMedia at all — so the shim answers "prompt" for device names
//    and lets the real gate stay the shell's consent bar. When the bridge
//    is impossible (no
//    parent, no RTCPeerConnection, old dashboard) the stubs reject and post
//    media-blocked to the parent, which shows a banner. The 12 s bridge
//    timeouts post media-blocked too — a stale dashboard shell (no message
//    listener) must surface instead of leaving the app's generic
//    permission-denied banner as the only clue.
// Injected ahead of every page script in frame-rewritten HTML only. The
// data-cfasync="false" attribute is Cloudflare Rocket Loader's documented
// opt-out (must stay the first attribute): the zone's Rocket Loader rewrites
// and re-inserts scripts on its own schedule, which delayed this shim past
// the page's own scripts — the page then called getUserMedia on a missing
// navigator.mediaDevices and showed its generic mic-denied banner before the
// bridge ever existed.
export const FRAME_STORAGE_SHIM = `<script data-cfasync="false">(function(){function make(){var d={};return{getItem:function(k){k=String(k);return Object.prototype.hasOwnProperty.call(d,k)?d[k]:null},setItem:function(k,v){d[String(k)]=String(v)},removeItem:function(k){delete d[String(k)]},clear:function(){d={}},key:function(i){return Object.keys(d)[i]||null},get length(){return Object.keys(d).length}}}function fix(n){try{window[n].getItem("ob")}catch(e){try{Object.defineProperty(window,n,{value:make(),configurable:true})}catch(e2){}}}fix("localStorage");fix("sessionStorage");try{document.cookie}catch(e){try{Object.defineProperty(document,"cookie",{get:function(){return""},set:function(){},configurable:true})}catch(e2){}}var of=window.fetch;if(of){window.fetch=function(i,n){n=n||{};if(!n.credentials)n.credentials="include";return of.call(this,i,n)}}var os=XMLHttpRequest.prototype.send;XMLHttpRequest.prototype.send=function(){this.withCredentials=true;return os.apply(this,arguments)};var oe=window.EventSource;if(oe){var WE=function(u,c){c=c||{};if(c.withCredentials===undefined)c.withCredentials=true;return new oe(u,c)};WE.prototype=oe.prototype;window.EventSource=WE};try{var obO=null;try{obO=window.origin}catch(e9){}if(obO==="null"||(window.location&&window.location.origin==="null")||!window.isSecureContext||!navigator.mediaDevices){var mid=0,mpe={},gw={},mpend={},macc={},mtr={};var say=function(m){m.source="open-bot-frame";try{parent.postMessage(m,"*")}catch(e){}};var die=function(m){say({type:"media-blocked"});return Promise.reject(new DOMException(m||"device access is unavailable in this frame","NotAllowedError"))};var ask=function(c,display){if(!window.RTCPeerConnection||!window.parent||window.parent===window)return die();return new Promise(function(res,rej){var id="m"+(++mid);mpe[id]={res:res,rej:rej};say({type:"media-request",id:id,display:!!display,audio:!!(c&&c.audio),video:display?true:!!(c&&c.video)});setTimeout(function(){if(mpe[id]){delete mpe[id];say({type:"media-blocked",error:"media bridge unavailable — the dashboard tab may be stale; refresh the dashboard page"});rej(new DOMException("media bridge unavailable","NotAllowedError"))}},12000)})};var gUM=function(c){c=c||{};if(!c.audio&&!c.video)return die();return ask(c,false)};var gDM=function(c){return ask(c,true)};try{Object.defineProperty(navigator,"mediaDevices",{value:{getUserMedia:gUM,getDisplayMedia:gDM,enumerateDevices:function(){return Promise.resolve([])},addEventListener:function(){},removeEventListener:function(){},ondevicechange:null},configurable:true})}catch(e){}try{Object.defineProperty(navigator,"geolocation",{value:{getCurrentPosition:function(ok,err,o){var id="g"+(++mid);gw[id]={ok:ok,err:err,kind:"current"};say({type:"geo-request",id:id,kind:"current",opts:o||{}});setTimeout(function(){if(gw[id]){delete gw[id];err&&err({code:3,message:"location bridge unavailable"})}},12000)},watchPosition:function(ok,err,o){var id="g"+(++mid);gw[id]={ok:ok,err:err,kind:"watch"};say({type:"geo-request",id:id,kind:"watch",opts:o||{}});return id},clearWatch:function(id){if(gw[id]){delete gw[id];say({type:"geo-clear",id:id})}}},configurable:true})}catch(e){}try{Object.defineProperty(navigator,"clipboard",{value:{writeText:function(t){return new Promise(function(res,rej){var id="c"+(++mid);gw[id]={res:res,rej:rej,kind:"clip"};say({type:"clip-write",id:id,text:String(t)})})}},configurable:true})}catch(e){}try{var pq0=null;try{pq0=navigator.permissions&&navigator.permissions.query?navigator.permissions.query.bind(navigator.permissions):null}catch(e0){}var pqr=function(d){var n=d&&d.name;if(n==="microphone"||n==="camera"||n==="geolocation"||n==="display-capture"||n==="midi")return Promise.resolve({state:"prompt",status:"prompt",name:n,onchange:null});if(pq0)return pq0(d);return Promise.reject(new DOMException("permission "+n+" is unknown","NotSupportedError"))};try{Object.defineProperty(navigator,"permissions",{value:{query:pqr},configurable:true})}catch(e2){if(navigator.permissions){navigator.permissions.query=pqr}}}catch(e){}var rMA=function(c){c=c||{};if(!window.parent||window.parent===window)return die();return new Promise(function(res,rej){var id="n"+(++mid);mpend[id]={res:res,rej:rej};say({type:"midi-request",id:id,sysex:!!c.sysex});setTimeout(function(){if(mpend[id]){delete mpend[id];say({type:"media-blocked",error:"midi bridge unavailable"});rej(new DOMException("midi bridge unavailable","NotAllowedError"))}},12000)})};try{Object.defineProperty(navigator,"requestMIDIAccess",{value:rMA,configurable:true})}catch(e){}var makeAccess=function(d){var byId={},acc={sysexEnabled:!!d.sysexEnabled,onstatechange:null};var mkPort=function(sp){var port={id:sp.id,name:sp.name,manufacturer:sp.manufacturer,state:sp.state,connection:sp.connection,type:sp.type,version:sp.version,onstatechange:null};port.open=function(){port.connection="open";say({type:"midi-port",id:d.id,portId:sp.id,op:"open"});return Promise.resolve(port)};port.close=function(){port.connection="closed";say({type:"midi-port",id:d.id,portId:sp.id,op:"close"});return Promise.resolve(port)};if(sp.type==="output"){port.send=function(data,ts){var arr=[];for(var i=0;i<data.length;i++)arr.push(data[i]&255);var m={type:"midi-send",id:d.id,portId:sp.id,data:arr};if(typeof ts==="number")m.timestamp=ts;say(m)}}else{Object.defineProperty(port,"onmidimessage",{get:function(){return port._h||null},set:function(fn){port._h=fn||null;say({type:fn?"midi-listen":"midi-unlisten",id:d.id,portId:sp.id})},configurable:true})}byId[sp.id]=port;return port};var mkMap=function(list){var m=new Map();(list||[]).forEach(function(sp){m.set(sp.id,mkPort(sp))});return m};acc.inputs=mkMap(d.inputs);acc.outputs=mkMap(d.outputs);acc._on=function(msg){if(msg.type==="midi-message"){var inp=acc.inputs.get(msg.portId);if(inp&&inp._h)inp._h({data:new Uint8Array(msg.data||[]),timeStamp:msg.ts||0,target:inp});return}if(msg.type==="midi-state"){var keep={},lists={input:msg.inputs||[],output:msg.outputs||[]};["input","output"].forEach(function(k){var map=k==="input"?acc.inputs:acc.outputs;lists[k].forEach(function(sp){keep[k+sp.id]=1;var pt=byId[sp.id];if(pt){pt.name=sp.name;pt.manufacturer=sp.manufacturer;pt.state=sp.state;pt.connection=sp.connection;pt.version=sp.version}else{pt=mkPort(sp);byId[sp.id]=pt;map.set(sp.id,pt)}});var gone=[];map.forEach(function(pt,id){if(!keep[k+id])gone.push(id)});gone.forEach(function(id){map.delete(id)})});var ch=msg.changed&&byId[msg.changed.id];if(ch&&ch.onstatechange)ch.onstatechange({target:ch});if(acc.onstatechange)acc.onstatechange({target:acc,port:ch})}};macc[d.id]=acc;return acc};window.addEventListener("message",function(ev){var d=ev.data;if(!d||d.source!=="open-bot-shell"||!d.id)return;var p=mpe[d.id];if(d.type==="media-denied"){if(p){delete mpe[d.id];p.rej(new DOMException(d.error||"user denied","NotAllowedError"))}return}if(d.type==="media-offer"&&p){delete mpe[d.id];var pc=new RTCPeerConnection();pc.ontrack=function(e){(mtr[d.id]||(mtr[d.id]=[])).push(e.track);var st=(e.streams&&e.streams[0])||new MediaStream([e.track]);st.getTracks().forEach(function(t){var os2=t.stop.bind(t);t.stop=function(){say({type:"media-release",id:d.id});os2()};t.addEventListener("ended",function(){say({type:"media-release",id:d.id})})});p.res(st)};pc.setRemoteDescription({type:"offer",sdp:d.sdp}).then(function(){return pc.createAnswer()}).then(function(a){return pc.setLocalDescription(a)}).then(function(){var done=false;var fin=function(){if(done)return;done=true;if(pc.localDescription)say({type:"media-answer",id:d.id,sdp:pc.localDescription.sdp})};if(pc.iceGatheringState==="complete"){fin();return}pc.addEventListener("icegatheringstatechange",function(){if(pc.iceGatheringState==="complete")fin()});setTimeout(fin,3000)}).catch(function(e){p.rej(new DOMException("media bridge failed: "+((e&&e.message)||e||"answer failed"),"NotAllowedError"));try{pc.close()}catch(e2){}});return}if(d.type==="media-track-state"){var arr=mtr[d.id];(d.tracks||[]).forEach(function(s2,i){var t=arr&&arr[i];if(!t)return;try{Object.defineProperty(t,"muted",{get:function(){return!!s2.muted},configurable:true})}catch(e3){}});return}
var q=mpend[d.id];if(d.type==="midi-access"&&q){delete mpend[d.id];q.res(makeAccess(d));return}if(d.type==="midi-denied"&&q){delete mpend[d.id];q.rej(new DOMException(d.error||"user denied","NotAllowedError"));return}var a2=macc[d.id];if(a2&&(d.type==="midi-message"||d.type==="midi-state")){a2._on(d);return}var w=gw[d.id];if(!w)return;if(d.type==="geo-response"){if(d.err){w.err&&w.err(d.err)}else{w.ok&&w.ok(d.pos)}if(w.kind==="current"){delete gw[d.id]}return}if(d.type==="clip-result"){delete gw[d.id];if(d.err){w.rej&&w.rej(new DOMException(d.err,"NotAllowedError"))}else{w.res&&w.res()}return}})}}catch(e){}})()</script>`

export function rewritePreviewHtml(
  html: string,
  prefix: string,
  storageShim = false,
  // More to run ahead of the page's own scripts, after the storage shim
  // (a plugin frame's `window.openbot` bridge).
  extraHead = "",
  documentRelative = false,
): string {
  const base = prefix.endsWith("/") ? prefix : `${prefix}/`
  const head = (storageShim ? FRAME_STORAGE_SHIM : "") + extraHead
  // Root-absolute sub-resources: attribute form (href/src plus the
  // media-heavy srcset/poster), and url(...) inside inline <style> blocks —
  // the style element is HTML content, so the CSS rewrite below never sees
  // it. Anything relative is handled by the injected <base>.
  const out = html
    .replace(
      /\b(href|src|action|poster|srcset)=(["'])\/(?!\/)/gi,
      `$1=$2${base}`,
    )
    .replace(
      /(<style[^>]*>)([\s\S]*?)(<\/style>)/gi,
      (_match, open: string, css: string, close: string) =>
        open + rewritePreviewCss(css, base) + close,
    )
    // Opt every script out of Cloudflare Rocket Loader. The zone rewrites and
    // re-inserts scripts on its own schedule, which defers Vite dev modules
    // past their preloads (credentials-mode mismatch warnings) and breaks HMR
    // inside sandboxed frames; data-cfasync="false" is Rocket Loader's
    // documented opt-out — the shim already carries it, page scripts need it
    // too.
    .replace(/<script(\s[^>]*)?>/gi, (tag, attrs: string | undefined) =>
      attrs && /\bdata-cfasync=/i.test(attrs)
        ? tag
        : `<script data-cfasync="false"${attrs ?? ""}>`,
    )
  // Nested documents already have a directory under the proxy prefix. Keep
  // that native base for fetch, XHR and sibling assets; absolute URLs above
  // still belong to the app root. Never interpolate request paths into HTML.
  if (documentRelative || /<base\s/i.test(out)) return `${head}${out}`
  if (/<head[^>]*>/i.test(out)) {
    return out.replace(
      /<head[^>]*>/i,
      (tag) => `${tag}${head}<base href="${base}">`,
    )
  }
  return `${head}<base href="${base}">${out}`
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

export function mintPreviewToken(
  userId: string,
  sessionId: string,
  now = Date.now(),
) {
  // Grants are otherwise removed only when an expired one is touched again;
  // a dashboard that mints and closes would keep them forever.
  for (const [key, grant] of grants)
    if (grant.expiresAt <= now) grants.delete(key)
  const token = Buffer.from(
    crypto.getRandomValues(new Uint8Array(32)),
  ).toString("base64url")
  const expiresAt = now + PREVIEW_TTL_MS
  grants.set(token, { userId, sessionId, expiresAt })
  return { token, expiresAt, frameUrl: previewFrameUrl(token) }
}

export function touchPreviewToken(
  token: string,
  now = Date.now(),
): Grant | null {
  const grant = grants.get(token)
  if (!grant || grant.expiresAt <= now) {
    grants.delete(token)
    return null
  }
  grant.expiresAt = now + PREVIEW_TTL_MS
  return grant
}

// Live frame grants: what the mint sweep above keeps bounded.
export function previewGrantCount() {
  return grants.size
}

export function clearPreviewTokens() {
  grants.clear()
  portCache.clear()
  previewAuth.clear()
  restarts.clear()
  lastWake.clear()
  wakeJobs.clear()
  reviveWindows.clear()
  awakeMemo.clear()
}

export async function readPreviewRegistry(
  userId: string,
  sessionId: string,
): Promise<PreviewRegistry | null> {
  if (!screenSessionId(sessionId)) return null
  const result = await opencodeExec(userId, [
    "cat",
    "--",
    previewRegistryPath(sessionId),
  ])
  if (result.code !== 0) return null
  return parsePreviewRegistryFull(result.stdout)
}

export async function readPreviewPort(userId: string, sessionId: string) {
  const registration = await readPreviewRegistry(userId, sessionId)
  const port = registration?.port ?? null
  const key = `${userId}\0${sessionId}`
  if (registration?.auth)
    previewAuth.set(key, { port: registration.port, ...registration.auth })
  else previewAuth.delete(key)
  return port
}

// A desktop that slept lost every preview server (its containers stop with
// it) while the registry files live on the home volume, so a request that
// comes back after the sleep still reaches a dead port. This reruns the
// agent's own registration through `ob-preview up` — the command the agent
// would run, on the desktop, with the script's own root/entry validation —
// and answers the port it took, or null when nothing came up. It is the
// rate-limited `revivePreview` that calls it (once per session per window,
// never for a session whose registry is gone), so a preview that is really
// down is not relaunched on every frame request.
export function restartPreviewAfterWake(
  userId: string,
  sessionId: string,
): Promise<number | null> {
  const key = `${userId}\0${sessionId}`
  const existing = restarts.get(key)
  if (existing) return existing
  const promise = restartPreviewAfterWakeInner(userId, sessionId).finally(
    () => {
      restarts.delete(key)
    },
  )
  restarts.set(key, promise)
  return promise
}

async function restartPreviewAfterWakeInner(userId: string, sessionId: string) {
  const registry = await readPreviewRegistry(userId, sessionId).catch(
    () => null,
  )
  // No registry, nothing to rerun — and no window spent: on a sleeping
  // desktop the file cannot even be read, and the relaunch the first load
  // after the wake needs must still be its own.
  if (!registry) return null
  const key = `${userId}\0${sessionId}`
  if (!reviveAllowed(key)) return null
  reviveWindows.set(key, { at: Date.now(), served: false })
  const target =
    registry.kind === "entry" && registry.entry
      ? ["--entry", registry.entry]
      : [registry.root]
  const result = await within(
    opencodeExec(userId, [
      "/usr/local/bin/ob-preview",
      "up",
      "--session",
      sessionId,
      ...target,
    ]),
    PREVIEW_RESTART_TIMEOUT_MS,
  ).catch(() => null)
  portCache.delete(`${userId}\0${sessionId}`)
  if (!result || result.ok !== true || result.value.code !== 0) return null
  return readPreviewPort(userId, sessionId).catch(() => null)
}

// A promise raced against a deadline: the loser is left running (the wake
// and the restart are shared, idempotent jobs) and never rejects late.
export type Within<T> =
  | { ok: true; value: T }
  | { ok: false; timedOut: true }
  | { ok: false; error: unknown }

function within<T>(promise: Promise<T>, ms: number): Promise<Within<T>> {
  return new Promise((resolve) => {
    let settled = false
    const done = (value: Within<T>) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    const timer = setTimeout(() => done({ ok: false, timedOut: true }), ms)
    promise.then(
      (value) => done({ ok: true, value }),
      (error) => done({ ok: false, error }),
    )
  })
}

async function cachedPreviewPort(userId: string, sessionId: string) {
  const key = `${userId}\0${sessionId}`
  const hit = portCache.get(key)
  const now = Date.now()
  if (
    hit &&
    now - hit.at < (hit.port === null ? PORT_CACHE_NULL_MS : PORT_CACHE_MS)
  )
    return hit.port
  const port = await readPreviewPort(userId, sessionId)
  portCache.set(key, { port, at: now })
  return port
}

function strippedHeaders(headers: Headers) {
  const out = new Headers(headers)
  out.delete("content-encoding")
  out.delete("content-length")
  out.delete("x-frame-options")
  // By these two the dashboard and `ob-preview relay` tell the control
  // plane's own answer from the preview's: an app that answered them would
  // speak for it — "Desktop asleep" in the pane, a relay that fails a
  // working preview.
  out.delete(FRAME_ANSWER_HEADER)
  out.delete("x-open-bot-preview-state")
  out.set("cache-control", "no-cache")
  out.set("referrer-policy", "no-referrer")
  return out
}

async function rewriteBody(
  upstream: Response,
  prefix: string,
): Promise<Response> {
  const type = upstream.headers.get("content-type") ?? ""
  const html = type.includes("text/html")
  const css = type.includes("text/css")
  if (!html && !css) {
    return new Response(upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: strippedHeaders(upstream.headers),
    })
  }
  const bytes = await upstream.arrayBuffer()
  if (bytes.byteLength > PREVIEW_HTML_LIMIT) {
    return new Response(bytes, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: strippedHeaders(upstream.headers),
    })
  }
  const text = new TextDecoder().decode(bytes)
  const body = html
    ? rewritePreviewHtml(text, prefix)
    : rewritePreviewCss(text, prefix)
  const headers = strippedHeaders(upstream.headers)
  if (html && !headers.get("content-type")?.includes("charset")) {
    headers.set("content-type", "text/html; charset=utf-8")
  }
  return new Response(body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers,
  })
}

// Credentialed CORS for the preview frame — the sandboxed iframe is an opaque
// origin, so its module scripts and credentialed fetches are cross-origin and
// fail without ACAO (same contract as the plugin frame proxy's pageFrameCors).
// Reflect is safe: the preview token gates the path, and no other /api/*
// response carries CORS headers, so a page that knows the token gains nothing
// by also sending cookies.
// Every answer the control plane itself produces on the frame route carries
// this: `ob-preview relay` reads it to tell that answer from the preview's,
// whatever the status or the body (a previewed app can answer a JSON `code`
// or a plain 404 of its own).
export const FRAME_ANSWER_HEADER = "x-open-bot-frame"

function ownAnswer(req: Request, response: Response) {
  const headers = new Headers(response.headers)
  headers.set(FRAME_ANSWER_HEADER, "error")
  return previewFrameCors(
    req,
    new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    }),
  )
}

export function previewFrameCors(req: Request, response: Response) {
  const headers = new Headers(response.headers)
  headers.set(
    "access-control-allow-origin",
    req.headers.get("origin") ?? "null",
  )
  headers.set("access-control-allow-credentials", "true")
  headers.set(
    "access-control-allow-methods",
    "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  )
  const asked = req.headers.get("access-control-request-headers")
  if (asked) headers.set("access-control-allow-headers", asked)
  else headers.delete("access-control-allow-headers")
  headers.append("vary", "Origin")
  headers.append("vary", "Access-Control-Request-Headers")
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

// The dashboard's embed answered through an uncaught throw before (#182):
// a dead preview port turned into a bare 500 "request failed", which the
// edge reports as 502 while the agent's own `curl 127.0.0.1` answers 200.
// Every hop the proxy adds is now a structured 502 naming the port and
// the hop that failed.
function upstreamError(
  req: Request,
  port: number,
  hop: string,
  error: unknown,
) {
  // The endpoint hop's text is docker's own ("No such container:
  // ob-oc-<user key>"): it names the user's container, so that hop carries
  // a fixed sentence instead.
  const reason =
    hop === "endpoint"
      ? "the desktop container address could not be resolved"
      : error instanceof Error
        ? error.message
        : String(error)
  return frameAnswer(
    req,
    502,
    {
      error: "preview upstream unreachable",
      code: "preview_upstream_unreachable",
      port,
      hop,
      reason: reason.slice(0, 200),
    },
    {
      title: "The preview could not be reached",
      detail: `The control plane could not reach the preview server (${hop}). Reload the page in a moment; if it stays, the agent's \`ob-preview relay\` names the hop.`,
    },
  )
}

type UpstreamAttempt =
  | { response: Response; hop?: undefined }
  | {
      response?: undefined
      hop: "upstream_connect" | "upstream_timeout"
      error: unknown
    }

// One upstream fetch bounded on connect plus headers only: the timer is
// cleared the moment the headers arrive, so a long-lived streamed body is
// never cut, and the hop names whether nothing answered or nothing came
// back in time.
async function fetchUpstream(
  dest: URL,
  req: Request,
  headers: Headers,
  timeoutMs: number,
): Promise<UpstreamAttempt> {
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)
  try {
    const response = await fetch(dest, {
      method: req.method,
      headers,
      redirect: "manual",
      body:
        req.method === "GET" || req.method === "HEAD" ? undefined : req.body,
      duplex: "half",
      signal: controller.signal,
    } as RequestInit)
    return { response }
  } catch (error) {
    return { hop: timedOut ? "upstream_timeout" : "upstream_connect", error }
  } finally {
    clearTimeout(timer)
  }
}

export type PreviewProxyOptions = {
  // Makes sure the caller's desktop is running — wakes a sleeping one
  // through the shared idempotent path, for a navigation of the embed that
  // has the person behind it (a click: isEmbedNavigation + userActivated).
  // The server wiring provides it; tests inject a fake. Without it a
  // sleeping desktop answers 404 as before.
  wake?: (userId: string) => Promise<unknown>
  // The desktop's start already in flight, if any: what a load with nobody
  // behind it may wait on — and only wait on.
  inflight?: (userId: string) => Promise<unknown> | null | undefined
  // The desktop's state, as `desktopPhase` reports it. A desktop that is
  // up owes nobody a wake — and a wake touches its idle clock; one that is
  // starting is only ever waited on. Unknown reads as sleeping.
  phase?: (userId: string) => Promise<"running" | "starting" | "sleeping">
  upstreamTimeoutMs?: number
  wakeWaitMs?: number
}

type DesktopPhase = "running" | "starting" | "sleeping"

// A load of the embed: the frame's own document, any way it is loaded.
// The line is the browser's Fetch Metadata, recorded from Chrome 154
// against a sandboxed iframe like the dashboard's: every navigation of the
// frame — its first load, a reload, a click or a script inside it, a form
// or a meta refresh — carries `sec-fetch-mode: navigate` + `sec-fetch-dest:
// iframe`; the page's script and fetches are cross-site with another mode
// (`no-cors`/`cors`, `script`/`empty`); a websocket upgrade carries no
// Fetch Metadata at all.
export function isEmbedNavigation(req: Request): boolean {
  return (
    req.headers.get("sec-fetch-mode") === "navigate" &&
    req.headers.get("sec-fetch-dest") === "iframe"
  )
}

// ...and whether the person is behind it: Chrome adds `sec-fetch-user: ?1`
// to a navigation only on user activation (a click on a link in the
// preview, Enter on a focused one, a form submit) — never to the frame's
// first load, a parent-driven reload, a script navigation or a meta refresh.
export function userActivated(req: Request): boolean {
  return req.headers.get("sec-fetch-user") === "?1"
}

export type FrameNotice = {
  title: string
  detail?: string
  reloadAfter?: number
  link?: { href: string; label: string }
}

// The small standalone document behind a control-plane notice in a frame:
// title, a line of detail, an optional link, and — when the answer is one the
// page may repeat by itself — a meta refresh that reloads the frame. It is
// the only thing a notice page may do: under `default-src 'none'` it loads
// nothing and runs no script. The inline colors are the light ones; a dark
// system gets a dark page through the sheet, which is why it overrides.
const FRAME_NOTICE_DARK =
  "@media (prefers-color-scheme:dark){body{background:#1b1d22;color:#e3e3e3 !important}p{color:#a8adb5 !important}a{color:#8ab4f8 !important}}"

export function frameNoticeHtml(notice: FrameNotice): string {
  const escapeHtml = (text: string) =>
    text.replace(
      /[&<>"']/g,
      (char) =>
        ({
          "&": "&amp;",
          "<": "&lt;",
          ">": "&gt;",
          '"': "&quot;",
          "'": "&#39;",
        })[char] ?? char,
    )
  const reload = notice.reloadAfter
    ? `<meta http-equiv="refresh" content="${notice.reloadAfter}">`
    : ""
  const detail = notice.detail
    ? `<p style="margin:0;color:#555">${escapeHtml(notice.detail)}</p>`
    : ""
  const link = notice.link
    ? `<p style="margin:12px 0 0"><a href="${escapeHtml(notice.link.href)}" style="color:#0b57d0">${escapeHtml(notice.link.label)}</a></p>`
    : ""
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${reload}<title>${escapeHtml(notice.title)}</title><style>${FRAME_NOTICE_DARK}</style><body style="font:15px/1.5 system-ui,sans-serif;color:#222;padding:24px"><h1 style="font-size:16px;margin:0 0 8px">${escapeHtml(notice.title)}</h1>${detail}${link}</body>`
}

// A frame answer a person can read: a navigation gets a small HTML notice
// that reloads itself when told to, everything else — the page's scripts
// and fetches, curl — the JSON the agent's `ob-preview relay` reads. Both
// carry the same headers.
function frameAnswer(
  req: Request,
  status: number,
  json: Record<string, unknown>,
  notice: FrameNotice,
  headers: Record<string, string> = {},
) {
  const wantsHtml = (req.headers.get("accept") ?? "").includes("text/html")
  if (!wantsHtml)
    return ownAnswer(req, Response.json(json, { status, headers }))
  return ownAnswer(
    req,
    new Response(frameNoticeHtml(notice), {
      status,
      headers: {
        ...headers,
        "content-type": "text/html; charset=utf-8",
        "content-security-policy":
          "default-src 'none'; style-src 'unsafe-inline'",
      },
    }),
  )
}

const ASLEEP_ERROR =
  "the desktop is asleep; loading the preview in the dashboard wakes it"

// Not retryable by itself: the same request would answer the same thing
// while the desktop sleeps. A click in the preview or the pane's Wake
// button is what wakes it — the embed's own activated load, or the fresh
// mint that opens it.
function asleepAnswer(req: Request, navigation: boolean, href: string) {
  // The header says it for the dashboard's keep-alive HEAD, which has no
  // body to read.
  return frameAnswer(
    req,
    503,
    {
      error: ASLEEP_ERROR,
      code: "preview_desktop_asleep",
      retryable: false,
    },
    {
      title: "Desktop asleep",
      detail: navigation
        ? "This preview's desktop is asleep. Wake it, or click a link in the page."
        : undefined,
      // The frame's own address, loaded by a click: the inline embed in a
      // chat has no preview bar, so the page offers the wake itself.
      link: navigation ? { href, label: "Wake the desktop" } : undefined,
    },
    { "x-open-bot-preview-state": "asleep" },
  )
}

// The desktop is coming up — on its own or on somebody's wake — and nothing
// is asked of the requester but to ask again.
function wakeFailedAnswer(req: Request, error: unknown) {
  const reason = wakeFailure(error)
  return frameAnswer(
    req,
    503,
    {
      error: "the desktop could not be woken for this preview",
      code: "preview_wake_failed",
      reason,
      retryable: false,
    },
    { title: "The desktop could not be started", detail: reason },
  )
}

function startingAnswer(req: Request) {
  return frameAnswer(
    req,
    503,
    {
      error: "the desktop is still starting",
      code: "preview_waking",
      retryable: true,
      retryAfterSeconds: WAKE_RETRY_SECONDS,
    },
    {
      title: "Starting the desktop…",
      detail: "The preview loads by itself as soon as it is up.",
      reloadAfter: WAKE_RETRY_SECONDS,
    },
    {
      "retry-after": String(WAKE_RETRY_SECONDS),
      "x-open-bot-preview-state": "starting",
    },
  )
}

// The desktop's state per the wiring's probe, with an answer that is not
// "up" kept a few seconds: an open page keeps asking while its desktop
// sleeps or boots, and each ask must not be a docker call. Only "not up" is
// remembered — a desktop may sleep at any moment, and a stale "up" would
// answer 404 where the next load should wake it.
async function desktopPhaseOf(
  options: PreviewProxyOptions,
  userId: string,
): Promise<DesktopPhase> {
  if (!options.phase) return "sleeping"
  const sleeping = awakeMemo.get(userId)
  if (sleeping && Date.now() - sleeping.at < AWAKE_MEMO_MS)
    return sleeping.phase
  let phase: DesktopPhase = "sleeping"
  try {
    phase = await options.phase(userId)
  } catch {
    phase = "sleeping"
  }
  if (phase === "running") awakeMemo.delete(userId)
  else awakeMemo.set(userId, { at: Date.now(), phase })
  return phase
}

type WakeResult =
  | { ok: true }
  | { ok: false; timedOut: true }
  | { ok: false; error: unknown }

function wakeResult(outcome: Within<unknown>): WakeResult {
  if (outcome.ok) return { ok: true }
  return "timedOut" in outcome
    ? { ok: false, timedOut: true }
    : { ok: false, error: outcome.error }
}

// The wake is the shared idempotent start; this adds what it lacks — a
// bound on the wait, one job per user, and no new attempt while the last
// one is unfinished or just failed.
async function wakeBounded(
  options: PreviewProxyOptions,
  wake: (userId: string) => Promise<unknown>,
  userId: string,
): Promise<WakeResult> {
  const running = wakeJobs.get(userId)
  if (running) return running
  const last = lastWake.get(userId)
  if (last && Date.now() - last.at < PREVIEW_WAKE_COOLDOWN_MS)
    return last.outcome === "timeout"
      ? { ok: false, timedOut: true }
      : { ok: false, error: last.error }
  const job = (async (): Promise<WakeResult> => {
    const outcome: WakeResult = wakeResult(
      await within(wake(userId), options.wakeWaitMs ?? PREVIEW_WAKE_WAIT_MS),
    )
    if (outcome.ok) lastWake.delete(userId)
    else if ("timedOut" in outcome)
      lastWake.set(userId, { at: Date.now(), outcome: "timeout" })
    else
      lastWake.set(userId, {
        at: Date.now(),
        outcome: "failed",
        error: outcome.error,
      })
    return outcome
  })()
  wakeJobs.set(userId, job)
  void job.then(
    () => {
      wakeJobs.delete(userId)
    },
    () => {
      wakeJobs.delete(userId)
    },
  )
  return job
}

// Why a wake failed, in a sentence the requester may read: the control
// plane's own refusals (capacity, images) are named; anything else —
// docker's text names the user's container — is not quoted.
function wakeFailure(error: unknown) {
  return error instanceof HttpError
    ? error.message.slice(0, 200)
    : "The desktop did not come up"
}

// Reruns the session's registration when its port answers nothing: at most
// once per window per session, shared with concurrent requests through
// `restartPreviewAfterWake`'s own single flight. `known` is the port the
// caller just tried; a registration that moved meanwhile is returned
// without a rerun, and a session whose registry cannot be read spends no
// window at all.
async function revivePreview(
  userId: string,
  sessionId: string,
  known: number,
): Promise<number | null> {
  const key = `${userId}\0${sessionId}`
  const current = await readPreviewPort(userId, sessionId).catch(() => null)
  if (current !== null && current !== known) return current
  // A sibling's rerun already in flight is joined before the window is
  // consulted, so one page load gets one restart and every request of it
  // the port it took.
  const inflight = restarts.get(key)
  if (inflight) return inflight
  // The fast refusal for a session that already spent its window; the
  // rerun itself records the window only when it really runs.
  if (!reviveAllowed(key)) return null
  portCache.delete(key)
  return restartPreviewAfterWake(userId, sessionId)
}

// Whether anything answers on the preview origin at all (any status).
async function upstreamAlive(base: string): Promise<boolean> {
  try {
    await fetch(`${base}/`, {
      method: "HEAD",
      redirect: "manual",
      signal: AbortSignal.timeout(UPSTREAM_ALIVE_TIMEOUT_MS),
    })
    return true
  } catch {
    return false
  }
}

type Addressed = { ok: true; base: string } | { ok: false; response: Response }

// The route's own catch. An exception inside the proxy is still the control
// plane answering on the frame route, so it carries the stamp like every
// other answer of its own — the generic 500 must never read as a page the
// preview served (`ob-preview relay` tells the two apart by that header).
export async function proxyPreviewFrame(
  req: Request,
  url: URL,
  server: UpgradeServer,
  options: PreviewProxyOptions = {},
): Promise<Response | undefined> {
  try {
    return await proxyPreview(req, url, server, options)
  } catch (error) {
    console.error(error)
    return ownAnswer(
      req,
      Response.json(
        { error: "request failed", code: "internal" },
        { status: 500 },
      ),
    )
  }
}

export async function proxyPreview(
  req: Request,
  url: URL,
  server: UpgradeServer,
  options: PreviewProxyOptions = {},
): Promise<Response | undefined> {
  const parsed = parsePreviewFramePath(url.pathname)
  if (!parsed) return ownAnswer(req, new Response("not found", { status: 404 }))
  if (req.method === "OPTIONS") {
    return previewFrameCors(req, new Response(null, { status: 204 }))
  }
  const grant = touchPreviewToken(parsed.token)
  if (!grant)
    return ownAnswer(req, new Response("preview expired", { status: 401 }))
  // The path is judged decoded at the parse; the origin is checked again
  // where it is used, for the socket as for the request.
  if (framePathLeavesOrigin(parsed.rest, url.search))
    return ownAnswer(req, new Response("not found", { status: 404 }))
  const framePath = `${url.pathname}${url.search}`
  // A missing port is also what a sleeping desktop answers (its exec
  // cannot run). The embed stays open while the person reads a static page,
  // so the desktop sleeps under it: the embed's own load with the person
  // behind it wakes the desktop here instead of answering 404 until the
  // dashboard is reloaded.
  let port = await cachedPreviewPort(grant.userId, grant.sessionId).catch(
    () => null,
  )
  const wake = options.wake
  if (port === null && wake) {
    const load = isEmbedNavigation(req)
    const start = load && req.method === "GET" && userActivated(req)
    // The person's own load is worth one uncached read: a registration that
    // just came back must not wait out the brief memory of its absence.
    let joined: Within<unknown> | null = null
    const fresh = start
      ? await readPreviewPort(grant.userId, grant.sessionId).catch(() => null)
      : null
    if (fresh !== null) port = fresh
    else {
      const phase = await desktopPhaseOf(options, grant.userId)
      // The person's own load — a click in the preview, Enter on its link —
      // is the one request that may start a desktop. Anything else of the
      // frame may only wait on a start that is already in flight: the
      // page's own script navigations and reloads, and every request of a
      // tab nobody is looking at, can bring back no desktop, least of all
      // one stopped on purpose.
      if (phase !== "running" && start && phase !== "starting") {
        // The request outlives the listener idle timeout through the boot.
        server.timeout?.(req, 0)
        const outcome = await wakeBounded(options, wake, grant.userId)
        if (!outcome.ok) {
          if ("timedOut" in outcome) return startingAnswer(req)
          return wakeFailedAnswer(req, outcome.error)
        }
      } else if (phase !== "running") {
        const join = load && req.method === "GET" && phase === "starting"
        const inflight = join ? options.inflight?.(grant.userId) : null
        if (!inflight) {
          if (phase === "starting") return startingAnswer(req)
          return asleepAnswer(req, load, framePath)
        }
        // Waiting on somebody else's start, never calling the wake.
        server.timeout?.(req, 0)
        joined = await within(
          inflight,
          options.wakeWaitMs ?? PREVIEW_WAKE_WAIT_MS,
        )
      }
      // Read again whatever happened above: a sibling navigation may have
      // brought the desktop back between the first read and here.
      port = await readPreviewPort(grant.userId, grant.sessionId).catch(
        () => null,
      )
    }
    // The start this load waited on is over, and there is no preview: said
    // as what it was — still starting (ask again), or a start that failed —
    // never a bare "not running", least of all to a person.
    if (port === null && joined) {
      if ("timedOut" in joined) return startingAnswer(req)
      if (!joined.ok) return wakeFailedAnswer(req, joined.error)
    }
  }
  if (port === null)
    return ownAnswer(
      req,
      new Response("preview is not running", { status: 404 }),
    )
  const requestHeaders = new Headers(req.headers)
  requestHeaders.delete("host")
  requestHeaders.delete("accept-encoding")
  requestHeaders.delete("cookie")
  requestHeaders.delete("authorization")
  const upgrade = req.headers.get("upgrade")?.toLowerCase() === "websocket"
  const key = `${grant.userId}\0${grant.sessionId}`
  const address = async (target: number): Promise<Addressed> => {
    const value = await endpoint(grant.userId, "opencode", target).catch(
      (error: unknown) => error as never,
    )
    return typeof value === "string"
      ? { ok: true, base: value }
      : { ok: false, response: upstreamError(req, target, "endpoint", value) }
  }
  let resolved = await address(port)
  if (!resolved.ok) return resolved.response
  // The desktop came back without its preview servers — they stop with the
  // container while the registry survives, and a page left open across the
  // sleep reconnects its socket once its desktop is up again. The session's
  // own registration is rerun once per window before the upgrade.
  if (upgrade && !(await upstreamAlive(resolved.base))) {
    const revived = await revivePreview(grant.userId, grant.sessionId, port)
    if (revived !== null) {
      port = revived
      resolved = await address(port)
      if (!resolved.ok) return resolved.response
      if (await upstreamAlive(resolved.base)) reviveServed(key)
    }
  }
  if (upgrade) {
    const auth = previewAuth.get(key)
    const wsBase = resolved.base.replace(/^http/, "ws")
    const ok = server.upgrade(req, {
      data: {
        kind: "proxy",
        target: `${wsBase}${parsed.raw}${url.search}`,
        ...(auth && auth.port === port
          ? {
              previewHeaders: {
                "x-open-bot-page-token": auth.page,
                "x-open-bot-owner-token": auth.owner,
              },
            }
          : {}),
        upstream: null,
        queue: [],
        onActivity: () => Boolean(touchPreviewToken(parsed.token)),
      },
    })
    return ok
      ? undefined
      : ownAnswer(req, new Response("upgrade failed", { status: 400 }))
  }
  const timeoutMs = options.upstreamTimeoutMs ?? PREVIEW_UPSTREAM_TIMEOUT_MS
  // The raw spelling: forwarded as it was asked. The decoded one used to be
  // rebuilt into a URL, which turned `%3F` and `%23` inside a segment into a
  // query and a fragment and `%2F` into a separator — another resource.
  const send = (target: string) => {
    requestHeaders.delete("x-open-bot-page-token")
    requestHeaders.delete("x-open-bot-owner-token")
    const registration = previewAuth.get(key)
    if (registration && registration.port === port) {
      requestHeaders.set("x-open-bot-page-token", registration.page)
      requestHeaders.set("x-open-bot-owner-token", registration.owner)
    }
    return fetchUpstream(
      new URL(`${parsed.raw}${url.search}`, target),
      req,
      requestHeaders,
      timeoutMs,
    )
  }
  let attempt = await send(resolved.base)
  if (attempt.response === undefined && attempt.hop === "upstream_connect") {
    // Nothing answers on the registered port. The usual way here is a
    // desktop that slept with the registry left behind and came back
    // without its preview servers (the dashboard mints only once the
    // desktop runs, so the request that finds it has never woken it):
    // rerun the session's own registration — once per window, shared with
    // sibling requests — and never more often for a preview that is really
    // down. A sibling may have done it already, so the registry is read
    // again first.
    const revived = await revivePreview(grant.userId, grant.sessionId, port)
    if (revived !== null) {
      port = revived
      const next = await address(port)
      if (!next.ok) return next.response
      attempt = await send(next.base)
      if (attempt.response !== undefined) reviveServed(key)
    }
  }
  if (attempt.response === undefined)
    return upstreamError(req, port, attempt.hop, attempt.error)
  try {
    return previewFrameCors(
      req,
      await rewriteBody(attempt.response, previewFrameUrl(parsed.token)),
    )
  } catch (error) {
    // The upstream died mid-body (the HTML/CSS rewrite buffers it).
    return upstreamError(req, port, "upstream_body", error)
  }
}

// The desktop daemon a preview mint resolves the session against. The
// dashboard's mint wakes a sleeping desktop first; the agent's mint runs
// inside its own desktop and only ever reports one that is not running.
export type PreviewDaemon = { base: string; headers: HeadersInit }

export async function agentPreviewDaemon(
  db: Db,
  agent: Pick<User, "id">,
): Promise<PreviewDaemon | Response> {
  const resolved = await resolveDesktopDaemon(db, agent)
  if (!resolved.ready)
    return Response.json(
      {
        error: resolved.error,
        ...(resolved.desktop
          ? { state: "desktop_down", desktop: resolved.desktop }
          : {}),
      },
      { status: resolved.status },
    )
  return { base: resolved.base, headers: resolved.headers }
}

// POST /api/preview/frame for either caller. The caller is already
// authenticated (session cookie, or the desktop LLM token), and everything
// is resolved on THAT user's desktop: a session id that lives on another
// user's desktop is simply not found, and a sandbox thread — which has no
// desktop preview — never gets a frame. The grant binds the root session
// (a subagent resolves to it), so the frame serves the preview its
// coordinator registered.
export async function mintPreviewFrame(
  db: Pick<Db, "sandboxBySession">,
  user: Pick<User, "id">,
  sessionIdRaw: string,
  daemon: () => Promise<PreviewDaemon | Response>,
): Promise<Response> {
  const sessionId = screenSessionId(sessionIdRaw)
  if (!sessionId)
    return Response.json(
      { error: "invalid thread id", code: "bad_session" },
      { status: 400 },
    )
  if (db.sandboxBySession?.(sessionId))
    return Response.json(
      { error: "sandbox threads have no preview", code: "preview_unavailable" },
      { status: 400 },
    )
  const resolved = await daemon()
  if (resolved instanceof Response) return resolved
  let root: string
  try {
    root = await resolveRootSession(resolved.base, resolved.headers, sessionId)
  } catch (error) {
    if (error instanceof HttpError)
      return Response.json(
        { error: error.message, code: error.code },
        { status: error.status },
      )
    throw error
  }
  if (db.sandboxBySession?.(root))
    return Response.json(
      { error: "sandbox threads have no preview", code: "preview_unavailable" },
      { status: 400 },
    )
  const port = await readPreviewPort(user.id, root)
  if (port === null)
    return Response.json({ error: "preview is not running" }, { status: 404 })
  const minted = mintPreviewToken(user.id, root)
  return Response.json({
    frameUrl: minted.frameUrl,
    expiresAt: minted.expiresAt,
  })
}
