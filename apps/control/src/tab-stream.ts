// Only the controller has both endpoints. Neither the receiver nor the app
// gets the other's credentials. No persisted media or reusable viewer URLs.
type Fields = Record<string, unknown>
export type TabScope = {
  user: string
  thread: string
  plugin: string
  install: string
  revision: string
}
type Viewer = {
  session: string
  frame: string
  key: string
  current: () => boolean
  seen: number
}
type Stream = TabScope & {
  source: string
  audio: boolean
  key: string
  current: () => boolean
  started: number
  seen: number
  viewer?: Viewer
  first: number
  bytes: number
  queue: string[]
}
const headers = { "cache-control": "no-store" }
const json = (body: unknown, status = 200) =>
  Response.json(body, { headers, status })
export const unavailable = () => json({ error: "share_unavailable" }, 403)
const target = (id: unknown) =>
  typeof id === "string" && /^[A-Fa-f0-9]{32}$/.test(id)
const grant = () => crypto.randomUUID()

// One explicitly published tab per account. Waiting for the viewer before
// starting the encoder gives every viewer the WebM initialization segment.
export class TabStreams {
  private active = new Map<string, Stream>()
  private pending = new Map<string, TabScope>()
  constructor(private now = Date.now) {}

  end(user: string, thread?: string) {
    const pending = this.pending.get(user)
    if (pending && (!thread || pending.thread === thread))
      this.pending.delete(user)
    const stream = this.active.get(user)
    if (stream && (!thread || stream.thread === thread))
      this.active.delete(user)
  }

  private get(user: string) {
    const s = this.active.get(user)
    if (!s) return
    const now = this.now()
    if (
      now - s.started >= 7_200_000 ||
      now - s.seen > 8000 ||
      (s.viewer && now - s.viewer.seen > 8000) ||
      (!s.viewer && now - s.started > 120_000) ||
      !this.authorized(s)
    ) {
      this.end(user)
      return
    }
    return s
  }

  // Losing the account database, even briefly, ends the grant.
  private authorized(s: Stream) {
    try {
      return s.current() && (!s.viewer || s.viewer.current())
    } catch {
      return false
    }
  }

  sweep() {
    for (const user of this.active.keys()) this.get(user)
  }

  // Hold can race the last desktop probe. Fence the outstanding admission
  // just like queued media, even when the owner immediately hands back.
  async admit(
    scope: TabScope,
    data: Fields,
    current: () => boolean,
    verify: () => Promise<boolean>,
  ) {
    if (
      this.pending.has(scope.user) ||
      this.get(scope.user) ||
      this.pending.size + this.active.size >= 32 ||
      !current()
    )
      return unavailable()
    this.pending.set(scope.user, scope)
    try {
      if (!(await verify()) || this.pending.get(scope.user) !== scope)
        return unavailable()
      return this.begin(scope, data, current)
    } finally {
      if (this.pending.get(scope.user) === scope)
        this.pending.delete(scope.user)
    }
  }

  begin(scope: TabScope, data: Fields, current: () => boolean) {
    if (
      this.get(scope.user) ||
      this.active.size >= 32 ||
      typeof data.tabId !== "string" ||
      !target(data.tabId) ||
      typeof data.audio !== "boolean" ||
      !current()
    )
      return unavailable()
    const key = grant()
    const now = this.now()
    this.active.set(scope.user, {
      ...scope,
      key,
      current,
      source: data.tabId,
      audio: data.audio,
      seen: now,
      started: now,
      first: 0,
      bytes: 0,
      queue: [],
    })
    return json({ key })
  }

  publish(user: string, data: Fields) {
    const s = this.get(user)
    if (!s || data.key !== s.key) return unavailable()
    if (data.op === "stop") {
      this.end(user)
      return json({ ended: true })
    }
    if (data.op === "chunk") {
      const next = s.first + s.queue.length
      if (
        !s.viewer ||
        typeof data.chunk !== "string" ||
        !data.chunk.length ||
        data.chunk.length > 1_400_000 ||
        data.chunk.length % 4 ||
        !/^[a-zA-Z0-9+/]+={0,2}$/.test(data.chunk) ||
        data.seq !== next
      )
        return unavailable()
      // Refuse a slow viewer rather than drop part of a WebM cluster.
      if (s.queue.length >= 32 || s.bytes + data.chunk.length > 4_000_000) {
        this.end(user)
        return unavailable()
      }
      s.queue.push(data.chunk)
      s.bytes += data.chunk.length
    } else if (data.op !== "poll") return unavailable()
    s.seen = this.now()
    return json({ attached: !!s.viewer })
  }

  view(
    scope: TabScope,
    session: string,
    frame: string,
    data: Fields,
    current: () => boolean,
  ) {
    const s = this.get(scope.user)
    if (
      !s ||
      s.plugin !== scope.plugin ||
      s.thread !== scope.thread ||
      s.install !== scope.install ||
      s.revision !== scope.revision ||
      !current()
    )
      return unavailable()
    if (data.op === "join") {
      if (
        s.viewer ||
        data.source !== "tab" ||
        s.audio !== data.audio ||
        (data.tabId !== undefined && data.tabId !== s.source)
      )
        return unavailable()
      s.viewer = { session, frame, key: grant(), seen: this.now(), current }
      return json({ key: s.viewer.key })
    }
    const v = s.viewer
    if (!v || v.session !== session || v.frame !== frame || v.key !== data.key)
      return unavailable()
    if (data.op === "stop") {
      this.end(scope.user)
      return json({ ended: true })
    }
    // Asking for the next sequence acknowledges the previous delivery.
    // Replaying a lost response is safe even for the initialization segment.
    if (data.op !== "pull" || !Number.isSafeInteger(data.seq))
      return unavailable()
    if (data.seq === s.first + 1 && s.queue.length) {
      s.bytes -= s.queue[0].length
      s.queue.shift()
      s.first++
    }
    if (data.seq !== s.first) return unavailable()
    v.seen = this.now()
    return s.queue.length
      ? new Response(Buffer.from(s.queue[0], "base64"), {
          headers: { ...headers, "content-type": "application/octet-stream" },
        })
      : new Response(null, { status: 204, headers })
  }
}

export const tabStreams = new TabStreams()
setInterval(() => tabStreams.sweep(), 2000).unref()
