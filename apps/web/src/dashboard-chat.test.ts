import { afterEach, expect, test } from "bun:test"
import {
  createStreamingTranscript,
  threadBubbles,
  type ChatMessage,
} from "./chat-view"
import { ChatSpeech, eligibleReply } from "./dashboard-chat"
import { coordinatedCapture, microphoneAvailable } from "./dashboard-microphone"

const originalFetch = globalThis.fetch
const originalAudio = Object.getOwnPropertyDescriptor(globalThis, "Audio")
const originalDevices = Object.getOwnPropertyDescriptor(
  navigator,
  "mediaDevices",
)
afterEach(() => {
  globalThis.fetch = originalFetch
  if (originalAudio) Object.defineProperty(globalThis, "Audio", originalAudio)
  else Reflect.deleteProperty(globalThis, "Audio")
  if (originalDevices)
    Object.defineProperty(navigator, "mediaDevices", originalDevices)
  else Reflect.deleteProperty(navigator, "mediaDevices")
})

function reply(
  id: string,
  text = id,
  completed = Date.now(),
  role = "assistant",
): ChatMessage {
  return {
    info: { id, role, time: { created: completed - 1, completed } },
    parts: [{ type: "text", text }],
  }
}
function projection(
  messages: ChatMessage[],
  overrides = new Map<string, unknown>(),
) {
  return threadBubbles(messages).map((message) =>
    eligibleReply({ message, mark: null, pendingId: null }, overrides),
  )
}
function eligible(...messages: ChatMessage[]) {
  return projection(messages).flatMap((r) => (r ? [r] : []))
}

test("eligible projection tracks all original sources and refuses unsupported bubbles", () => {
  const a = reply("a", "hi")
  const b = reply("b", "answer")
  const result = eligible(a, b)
  expect(result.map((r) => r.id)).toEqual(["b"])
  expect(result[0].sources.map((s) => s.id)).toEqual(["a", "b"])
  expect(projection([a, b], new Map([["a", null]]))).toEqual([undefined])
  expect(
    eligible(reply("c", "[cron-result:job]\nprivate", Date.now(), "user")),
  ).toBeEmpty()
  expect(eligible(reply("x", "private", Date.now(), "system"), a)).toBeEmpty()
  expect(eligible(a, reply("x", "private", Date.now(), "tool"))).toBeEmpty()
  expect(
    eligible(reply("a", "unfinished", 0), reply("b", "answer", 2)),
  ).toBeEmpty()
  expect(eligible(reply("", "missing"), b)).toBeEmpty()
  expect(eligible(reply("a", "```json\nsecret\n```"))).toBeEmpty()
  const transcript = createStreamingTranscript()
  const first = transcript([a, b], [])
  const second = transcript([a, b, reply("c")], [])
  expect(first[0]?.message.speechSources).toHaveLength(2)
  expect(second[0]?.message.speechSources).toHaveLength(3)
})

function fixture() {
  const errors: string[] = []
  const spoken: string[] = []
  const leases: number[] = []
  const played: FakeAudio[] = []
  let verify = true
  let hold: Promise<void> | undefined
  class FakeAudio extends EventTarget {
    paused = false
    async play() {
      played.push(this)
    }
    pause() {
      this.paused = true
    }
  }
  Object.defineProperty(globalThis, "Audio", {
    configurable: true,
    value: FakeAudio,
  })
  globalThis.fetch = (async (input: string, init: RequestInit) => {
    if (input === "/api/dashboard-actions") {
      expect(JSON.parse(String(init.body))).toEqual({
        op: "verify",
        token: "review",
      })
      return Response.json({ ok: verify })
    }
    expect(input).toBe("/api/tts")
    const text = JSON.parse(String(init.body)).text
    if (text !== "native")
      expect(new Headers(init.headers).get("x-ob-speech-approval")).toBe(
        "review",
      )
    spoken.push(text)
    await hold
    return new Response("audio")
  }) as typeof fetch
  const speaker = new ChatSpeech(
    () => {},
    (until) => leases.push(until),
    (error) => errors.push(error),
  )
  speaker.update(eligible(reply("a")), true, true, false)
  return {
    errors,
    speaker,
    spoken,
    played,
    leases,
    revoke() {
      verify = false
    },
    pause() {
      let resume!: () => void
      hold = new Promise<void>((resolve) => {
        resume = resolve
      })
      return resume
    },
  }
}

const pick = { action: "chat.readMessage", target: "pick" } as const
const auto = { action: "chat.autoRead", enabled: true } as const
test("a growing burst, changed message and mixed roles invalidate old reviews", () => {
  const { speaker } = fixture()
  const prepared = speaker.prepare(pick, "a")
  expect(prepared.valid()).toBe(true)
  speaker.update(eligible(reply("a", "edited")), true, true, false)
  expect(prepared.valid()).toBe(false)
  speaker.update(eligible(reply("a"), reply("b")), true, true, false)
  expect(prepared.valid()).toBe(false)
  expect(() => prepared.start(new AbortController().signal, "review")).toThrow(
    "stale_context",
  )
  expect(() => speaker.prepare(pick, "a")).toThrow("unavailable")
})

test("provider switch after speech fetch suppresses playback", async () => {
  const f = fixture()
  const resume = f.pause()
  const operation = f.speaker
    .prepare(pick, "a")
    .start(new AbortController().signal, "review")
  await Bun.sleep(1)
  expect(f.spoken).toEqual(["a"])
  f.revoke()
  resume()
  await operation.done
  expect(f.played).toBeEmpty()
  expect(f.errors).toEqual(["stale_context"])
})

test("a late response cannot play after revocation, replacement, or Stop", async () => {
  for (const end of ["abort", "stop", "changed"]) {
    const f = fixture()
    const resume = f.pause()
    const controller = new AbortController()
    const operation = f.speaker
      .prepare(pick, "a")
      .start(controller.signal, "review")
    await Bun.sleep(1)
    if (end === "abort") controller.abort()
    else if (end === "stop") operation.stop()
    else f.speaker.update(eligible(reply("a", "edited")), true, true, false)
    await operation.done
    resume()
    await Bun.sleep(1)
    expect(f.played).toBeEmpty()
  }
})

test("automatic playback skips history and re-grouped sources, leaves native preference untouched", async () => {
  const f = fixture()
  const operation = f.speaker
    .prepare(auto)
    .start(new AbortController().signal, "review")
  const later = Date.now() + 100
  const b = reply("b", "next", later)
  f.speaker.update(
    eligible(reply("older", "history", later - 5000)),
    true,
    true,
    false,
  )
  expect(f.spoken).toBeEmpty()
  f.speaker.update(eligible(b), true, true, false)
  await Bun.sleep(1)
  expect(f.spoken).toEqual(["next"])
  f.played[0].dispatchEvent(new Event("ended"))
  f.speaker.update(
    eligible(b, reply("c", "more", later + 1)),
    true,
    true,
    false,
  )
  f.speaker.native("b", "next", true)
  expect(f.spoken).toEqual(["next"])
  f.speaker.update(eligible(b), true, true, true)
  await operation.done
  expect(f.leases.at(-1)).toBe(0)
  expect(() => f.speaker.prepare(auto)).toThrow("busy")
})

test("a stale Stop cannot interrupt a new native playback", async () => {
  const f = fixture()
  const operation = f.speaker
    .prepare(pick, "a")
    .start(new AbortController().signal, "review")
  await Bun.sleep(1)
  expect(() => f.speaker.prepare(pick, "a")).toThrow("busy")
  f.speaker.native("new", "native")
  await operation.done
  operation.stop()
  await Bun.sleep(1)
  expect(f.played.map((a) => a.paused)).toEqual([true, false])
  f.speaker.stop()
})

test("dashboard recording excludes live voice and plugin microphones, including pending grants", async () => {
  const track = { kind: "audio", readyState: "live" }
  let resume!: (stream: MediaStream) => void
  const stream = { getTracks: () => [track] } as unknown as MediaStream
  const pending = new Promise<MediaStream>((resolve) => {
    resume = resolve
  })
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: () => pending },
  })
  const take = coordinatedCapture({ audio: true }, true)
  expect(microphoneAvailable(false)).toBe(false)
  await expect(coordinatedCapture({ audio: true })).rejects.toThrow("in use")
  resume(stream)
  await take
  expect(microphoneAvailable(true)).toBe(false)
  track.readyState = "ended"
  expect(microphoneAvailable(false)).toBe(true)
  track.readyState = "live"
  await coordinatedCapture({ audio: true })
  await expect(coordinatedCapture({ audio: true }, true)).rejects.toThrow(
    "in use",
  )
  track.readyState = "ended"
  expect(microphoneAvailable(true)).toBe(true)
})

test("cancelling an unanswered browser prompt immediately releases its reservation and stops late tracks", async () => {
  let released = 0
  let resume!: (stream: MediaStream) => void
  const pending = new Promise<MediaStream>((resolve) => {
    resume = resolve
  })
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: () => pending },
  })
  const controller = new AbortController()
  const take = coordinatedCapture({ audio: true }, true, controller.signal)
  expect(microphoneAvailable(false)).toBe(false)
  controller.abort()
  expect(microphoneAvailable(false)).toBe(true)
  resume({
    getTracks: () => [
      {
        stop() {
          released++
        },
      },
    ],
  } as unknown as MediaStream)
  await expect(take).rejects.toThrow()
  expect(released).toBe(1)
})
