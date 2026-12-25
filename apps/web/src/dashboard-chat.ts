import type { DashboardRequest } from "../../../packages/plugin-kit/src/dashboard-actions"
import { speakableText, type TranscriptEntry } from "./chat-view"
import { verifyDashboardSpeech } from "./dashboard-speech"

export type DashboardOperation = { done: Promise<void>; stop: () => void }
export type DashboardPrepared = {
  valid: () => boolean
  start: (signal: AbortSignal, token: string) => DashboardOperation
}
export type DashboardChat = {
  thread: string
  element: () => HTMLElement | null
  messages: () => { id: string; text: string }[]
  prepare: (request: DashboardRequest, message?: string) => DashboardPrepared
}
export type DashboardComposer = Pick<DashboardChat, "prepare">

// The streaming transcript reuses immutable leading rows. Avoid re-parsing all
// their markdown on every update to the last assistant response.
const speechText = new WeakMap<TranscriptEntry["message"], string>()

export function eligibleReply(
  { message, mark, pendingId }: TranscriptEntry,
  overrides: ReadonlyMap<string, unknown>,
) {
  const sources = message.speechSources
  if (
    mark ||
    pendingId ||
    message.rendererExcluded ||
    message.handoff ||
    message.council ||
    message.preview ||
    !sources?.length ||
    sources.some(
      (source) =>
        !source.id ||
        source.role !== "assistant" ||
        !source.completed ||
        overrides.has(source.id),
    )
  )
    return
  let text = speechText.get(message)
  if (text === undefined) {
    text = speakableText(message.text)
    speechText.set(message, text)
  }
  if (!text) return
  return { id: message.lastMessageId, text, sources }
}

type Reply = NonNullable<ReturnType<typeof eligibleReply>>

function unchanged(reply: Reply, current?: Reply) {
  return (
    current &&
    reply.id === current.id &&
    reply.text === current.text &&
    reply.sources.length === current.sources.length &&
    reply.sources.every((s, i) => {
      const next = current.sources[i]
      return (
        s.id === next.id &&
        s.text === next.text &&
        s.completed === next.completed
      )
    })
  )
}

export function cancellable(
  signal: AbortSignal,
  cancel: () => void,
): DashboardOperation & { finish: () => void } {
  let finish!: () => void
  const done = new Promise<void>((resolve) => {
    finish = () => {
      signal.removeEventListener("abort", cancel)
      resolve()
    }
  })
  signal.addEventListener("abort", cancel, { once: true })
  return { done, stop: cancel, finish }
}

type Playback = {
  key: string
  controller: AbortController
  audio?: HTMLAudioElement
  url?: string
  reply?: Reply
  finish: () => void
}

type Lease = {
  token: string
  after: number
  finish: () => void
  seen: Set<string>
  queue: Reply[]
}

/** A single player per chat arbitrates host clicks, native auto-read and
 * reviewed plugin requests. Handles capture the particular playback they own. */
export class ChatSpeech {
  private playback?: Playback
  private lease?: Lease
  private replies: Reply[] = []
  private enabled = false
  private nativeAuto = false
  private available = false
  private readonly spoken = new Set<string>()
  constructor(
    private readonly show: (key: string | null, loading: boolean) => void,
    private readonly showLease: (until: number) => void,
    private readonly error: (message: string) => void,
  ) {}

  update(
    replies: Reply[],
    enabled: boolean,
    available: boolean,
    nativeAuto: boolean,
  ) {
    this.enabled = enabled
    this.available = available
    this.nativeAuto = nativeAuto
    this.replies = replies
    if (
      this.playback?.reply &&
      (!enabled || !this.current(this.playback.reply))
    )
      this.stop()
    if (!this.lease) return
    if (!enabled || nativeAuto) return this.stopLease()
    const { seen, queue, after } = this.lease
    for (const reply of replies) {
      if (
        reply.sources.every(
          (s) =>
            s.completed! > after && !seen.has(s.id) && !this.spoken.has(s.id),
        )
      )
        queue.push(reply)
      for (const source of reply.sources) seen.add(source.id)
    }
    this.drain()
  }

  private current(reply: Reply) {
    return unchanged(
      reply,
      this.replies.find((r) => r.id === reply.id),
    )
  }

  messages() {
    return this.replies.map(({ id, text }) => ({ id, text }))
  }

  prepare(request: DashboardRequest, message?: string): DashboardPrepared {
    if (!this.enabled || !this.available) throw Error("unavailable")
    const auto = request.action === "chat.autoRead" && request.enabled === true
    if ((auto && this.nativeAuto) || this.playback || this.lease)
      throw Error("busy")
    const resolve = () =>
      request.target === "latestReply"
        ? this.replies.at(-1)
        : this.replies.find((r) => r.id === message)
    const reply = resolve()
    if (!auto && (request.action !== "chat.readMessage" || !reply))
      throw Error("unavailable")
    const valid = () =>
      this.enabled &&
      this.available &&
      !this.playback &&
      !this.lease &&
      (auto ? !this.nativeAuto : !!reply && !!unchanged(reply, resolve()))
    return {
      valid,
      start: (signal, token) => {
        if (!valid() || signal.aborted || !token) throw Error("stale_context")
        if (auto) {
          const after = Date.now()
          const until = after + 600_000
          const op = cancellable(signal, () => {
            if (this.lease === lease) this.stopLease()
          })
          const timer = setTimeout(op.stop, until - after)
          const lease: Lease = {
            after,
            token,
            queue: [],
            seen: new Set(
              this.replies.flatMap((r) => r.sources.map((s) => s.id)),
            ),
            finish: () => {
              clearTimeout(timer)
              op.finish()
            },
          }
          this.lease = lease
          this.showLease(until)
          return op
        }
        const op = cancellable(signal, () => {
          if (this.playback === playback) this.end(playback)
        })
        const playback = this.play(
          reply!.id,
          reply!.text,
          op.finish,
          reply,
          token,
        )
        return op
      },
    }
  }

  private drain() {
    if (!this.lease || this.playback || !this.available) return
    while (this.lease.queue.length) {
      const next = this.lease.queue.shift()!
      if (
        !this.current(next) ||
        next.sources.some((s) => this.spoken.has(s.id))
      )
        continue
      this.play(next.id, next.text, () => this.drain(), next, this.lease.token)
      return
    }
  }

  private stopLease() {
    const lease = this.lease
    if (!lease) return
    this.lease = undefined
    lease.finish()
    this.showLease(0)
    if (this.playback?.reply) this.end(this.playback)
  }

  stop = () => {
    this.stopLease()
    if (this.playback) this.end(this.playback)
  }

  native = (key: string, raw: string, auto = false) => {
    const text = speakableText(raw)
    if (!text || (auto && (this.spoken.has(key) || this.playback))) return
    this.stop()
    this.play(key, text, () => {})
  }

  private end(playback: Playback) {
    if (this.playback !== playback) return
    this.playback = undefined
    playback.controller.abort()
    playback.audio?.pause()
    if (playback.url) URL.revokeObjectURL(playback.url)
    this.show(null, false)
    playback.finish()
  }

  private play(
    key: string,
    text: string,
    finish: () => void,
    reply?: Reply,
    token?: string,
  ) {
    const playback: Playback = {
      key,
      controller: new AbortController(),
      reply,
      finish,
    }
    this.playback = playback
    this.show(key, true)
    this.spoken.add(key)
    for (const source of (reply ?? this.replies.find((r) => r.id === key))
      ?.sources ?? [])
      this.spoken.add(source.id)
    void this.fetchAndPlay(playback, text, token)
    return playback
  }

  private async fetchAndPlay(playback: Playback, text: string, token?: string) {
    const { signal } = playback.controller
    const check = async () => {
      if (
        token &&
        (!(await verifyDashboardSpeech(token)) ||
          !this.enabled ||
          !playback.reply ||
          !this.current(playback.reply))
      )
        throw Error("stale_context")
    }
    try {
      if (token) await check()
      if (signal.aborted) return
      const response = await fetch("/api/tts", {
        signal,
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(token && { "x-ob-speech-approval": token }),
        },
        body: JSON.stringify({ text }),
      })
      if (!response.ok)
        throw Error(
          (await response.json().catch(() => null))?.error ??
            "read-aloud failed",
        )
      const blob = await response.blob()
      if (signal.aborted) return
      if (token) await check()
      if (signal.aborted) return
      playback.url = URL.createObjectURL(blob)
      const audio = new Audio(playback.url)
      playback.audio = audio
      audio.addEventListener("ended", () => this.end(playback))
      audio.addEventListener("error", () => {
        if (signal.aborted) return
        this.stop()
        this.error("Audio playback failed")
      })
      await audio.play()
      if (!signal.aborted) this.show(playback.key, false)
    } catch (caught) {
      if (signal.aborted) return
      this.stop()
      this.error(caught instanceof Error ? caught.message : "read-aloud failed")
    }
  }
}
