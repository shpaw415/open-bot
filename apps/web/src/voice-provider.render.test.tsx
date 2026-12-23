import { GlobalRegistrator } from "@happy-dom/global-registrator"

if (!GlobalRegistrator.isRegistered)
  GlobalRegistrator.register({ url: "http://localhost/" })
;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true

import { describe, expect, test } from "bun:test"
import { act, StrictMode } from "react"
const { createRoot } = await import("react-dom/client")
const { VoiceProvider } = await import("./VoiceProvider")

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function flush(ms = 30) {
  await act(async () => {
    await sleep(ms)
  })
}

// The public catalog shape served by GET /api/voice (voiceProvidersPublic).
const PROVIDERS = [
  {
    id: "cloudflare-stt",
    label: "Cloudflare Workers AI",
    kind: "stt",
    vaultSlug: "cloudflare",
    fields: [
      {
        key: "accountId",
        label: "Account ID",
        placeholder: "Cloudflare account ID",
        required: true,
        hint: "The 32-character ID from the Cloudflare dashboard.",
      },
      {
        key: "apiKey",
        label: "API token",
        placeholder: "Cloudflare API token",
        required: true,
        secret: true,
      },
    ],
    models: [
      {
        id: "@cf/openai/whisper-large-v3-turbo",
        label: "Whisper Large v3 Turbo",
      },
      { id: "@cf/deepgram/nova-3", label: "Deepgram Nova-3", streaming: "realtime" },
    ],
    defaultModel: "@cf/openai/whisper-large-v3-turbo",
    voices: null,
    defaultVoice: "",
  },
  {
    id: "xai-tts",
    label: "xAI (Grok Voice)",
    kind: "tts",
    vaultSlug: "xai",
    fields: [
      {
        key: "apiKey",
        label: "API key",
        placeholder: "xAI API key",
        required: true,
        secret: true,
      },
    ],
    models: [],
    defaultModel: "",
    voices: {
      options: [
        { id: "ara", label: "Ara" },
        { id: "eve", label: "Eve" },
      ],
      allowCustom: true,
    },
    defaultVoice: "eve",
  },
  {
    id: "cloudflare-tts",
    label: "Cloudflare Workers AI",
    kind: "tts",
    vaultSlug: "cloudflare",
    fields: [
      {
        key: "accountId",
        label: "Account ID",
        placeholder: "Cloudflare account ID",
        required: true,
      },
      {
        key: "apiKey",
        label: "API token",
        placeholder: "Cloudflare API token",
        required: true,
        secret: true,
      },
    ],
    models: [
      { id: "@cf/myshell-ai/melotts", label: "MeloTTS" },
      {
        id: "@cf/deepgram/aura-1",
        label: "Deepgram Aura 1",
        voices: { options: [{ id: "angus", label: "Angus" }] },
        defaultVoice: "angus",
      },
    ],
    defaultModel: "@cf/myshell-ai/melotts",
    voices: null,
    defaultVoice: "",
  },
]

function installFetch(voice: unknown, mode: string) {
  const realFetch = globalThis.fetch
  globalThis.fetch = ((input: RequestInfo | URL) => {
    const path = String(input).replace(/^https?:\/\/[^/]+/, "")
    if (
      path.startsWith(
        "/api/model-inventory?scope=personal&kind=stt&provider=cloudflare-stt",
      )
    ) {
      return Promise.resolve(
        Response.json({
          status: "live",
          source: "vault",
          hasAccountId: true,
          updatedAt: null,
          models: [
            { id: "@cf/deepgram/nova-3" },
            { id: "@cf/openai/whisper-large-v3-turbo" },
            { id: "wrong-side" },
          ],
        }),
      )
    }
    if (path.startsWith("/api/model-inventory?") && path.includes("provider=cloudflare-tts")) {
      return Promise.resolve(Response.json({
        status: "live", source: "saved", hasAccountId: true, updatedAt: null,
        models: [
          { id: "@cf/deepgram/aura-1" },
          { id: "@cf/new/voice-en", speech: {
            format: "aura-mp3", language: "en", speaker: "river", speakers: ["river"], maxChars: 1500,
          } },
        ],
      }))
    }
    if (path.startsWith("/api/model-inventory?") && path.includes("provider=xai-tts")) {
      return Promise.resolve(Response.json({
        status: "builtin", source: "saved", hasVaultKey: true, models: [],
      }))
    }
    const body = path === "/api/voice" ? voice : { team: { mode } }
    return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }))
  }) as typeof fetch
  return () => {
    globalThis.fetch = realFetch
  }
}

async function renderVoice(voice: unknown, mode = "personal") {
  const restore = installFetch(voice, mode)
  const container = document.createElement("div")
  document.body.appendChild(container)
  const root = createRoot(container)
  act(() => {
    root.render(
      <StrictMode>
        <VoiceProvider />
      </StrictMode>,
    )
  })
  await flush()
  return {
    container,
    cleanup: async () => {
      act(() => root.unmount())
      container.remove()
      restore()
      await flush(5)
    },
  }
}

const count = (text: string, needle: string) => text.split(needle).length - 1

describe("VoiceProvider — only the selected provider's fields render", () => {
  test("tests follow effective overrides even when saved credentials disagree", async () => {
    const { container, cleanup } = await renderVoice({
      providers: PROVIDERS,
      stt: { ready: true, override: { model: "personal-mic" } },
      tts: { provider: "xai-tts", hasKey: true, ready: false, override: {} },
    })
    try {
      expect(container.textContent).toContain("personal-mic")
      expect(container.textContent).toContain("Test microphone")
      expect(container.textContent).toContain("TTS model is unavailable")
      expect(container.textContent).not.toContain("Test playback")
    } finally {
      await cleanup()
    }
  })
  test("vault locks are independent and discarding a replacement keeps the saved override", async () => {
    const { container, cleanup } = await renderVoice({
      providers: PROVIDERS,
      stt: { provider: "cloudflare-stt" },
      tts: { provider: "xai-tts", hasKey: true, keySource: "setup" },
    })
    try {
      const [stt, tts] = container.querySelectorAll<HTMLInputElement>('input[type="password"]')
      const [, toggle] = container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')
      expect(container.textContent).toContain("saved override")
      expect(tts.disabled).toBe(true)
      act(() => toggle.click())
      expect(stt.disabled).toBe(true)
      expect(tts.disabled).toBe(false)
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(tts, "draft")
        tts.dispatchEvent(new Event("input", { bubbles: true }))
      })
      expect(container.textContent).toContain("Unsaved")
      act(() => toggle.click())
      expect(tts.disabled).toBe(true)
      expect(container.textContent).not.toContain("Unsaved")
      act(() => toggle.click())
      expect(tts.value).toBe("")
    } finally {
      await cleanup()
    }
  })
  test("unknown scope blocks edits until a retry verifies team mode", async () => {
    const { container, cleanup } = await renderVoice({}, "unknown")
    try {
      expect(container.textContent).not.toContain("Save voice")
      installFetch({ providers: PROVIDERS, stt: { hasKey: true } }, "team")
      act(() => container.querySelector("button")?.click())
      await flush()
      expect(container.textContent).toContain("Managed by your admin")
      expect(container.textContent).toContain("Test microphone")
      expect(container.textContent).not.toContain("Remove")
    } finally {
      await cleanup()
    }
  })
  test("canceling during microphone permission releases late tracks without uploading", async () => {
    const { container, cleanup } = await renderVoice({
      providers: PROVIDERS,
      stt: { provider: "cloudflare-stt", hasKey: true },
    })
    const devices = Object.getOwnPropertyDescriptor(navigator, "mediaDevices")
    const recorder = Object.getOwnPropertyDescriptor(
      globalThis,
      "MediaRecorder",
    )
    const permission = Promise.withResolvers<unknown>()
    let stopped = false
    let uploads = 0
    try {
      globalThis.fetch = (async (_input: RequestInfo | URL) => {
        uploads++
        return Response.json({})
      }) as typeof fetch
      Object.defineProperty(navigator, "mediaDevices", {
        configurable: true,
        value: { getUserMedia: () => permission.promise },
      })
      Object.defineProperty(globalThis, "MediaRecorder", {
        configurable: true,
        value: class {},
      })
      const click = (label: string) =>
        act(() =>
          Array.from(container.querySelectorAll("button"))
            .find((b) => b.textContent === label)
            ?.click(),
        )
      click("Test microphone")
      expect(container.textContent).toContain(
        "Waiting for microphone permission",
      )
      click("Cancel test")
      permission.resolve({
        getTracks: () => [
          {
            stop: () => {
              stopped = true
            },
          },
        ],
      })
      await flush()
      expect(stopped).toBe(true)
      expect(uploads).toBe(0)
      expect(container.textContent).toContain("Test canceled")
    } finally {
      if (devices) Object.defineProperty(navigator, "mediaDevices", devices)
      else Reflect.deleteProperty(navigator, "mediaDevices")
      if (recorder) Object.defineProperty(globalThis, "MediaRecorder", recorder)
      else Reflect.deleteProperty(globalThis, "MediaRecorder")
      await cleanup()
    }
  })
  test("voice tests disclose charges and request playback only on click", async () => {
    const { container, cleanup } = await renderVoice({
      providers: PROVIDERS,
      stt: { provider: "cloudflare-stt", hasKey: true },
      tts: { provider: "xai-tts", hasKey: true },
    })
    try {
      const requests: string[] = []
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        requests.push(String(input))
        return new Response("", { status: 503 })
      }) as typeof fetch
      expect(container.textContent).toContain("provider charges")
      expect(container.textContent).toContain("Test microphone")
      expect(container.querySelector("audio")).toBeNull()
      act(() =>
        Array.from(container.querySelectorAll("button"))
          .find((b) => b.textContent === "Test playback")
          ?.click(),
      )
      await flush()
      expect(requests).toEqual(["/api/tts"])
      expect(container.textContent).toContain("Speech generation failed (503)")

      globalThis.fetch = Object.assign(
        async () =>
          Response.json(
            { error: "Cloudflare Workers AI failed (400): bad audio" },
            { status: 502 },
          ),
        { preconnect: globalThis.fetch.preconnect },
      )
      act(() =>
        Array.from(container.querySelectorAll("button"))
          .find((b) => b.textContent === "Test playback")
          ?.click(),
      )
      await flush()
      expect(container.textContent).toContain(
        "Cloudflare Workers AI failed (400): bad audio",
      )

      globalThis.fetch = Object.assign(
        async () => Response.json({ error: { nested: true } }, { status: 502 }),
        { preconnect: globalThis.fetch.preconnect },
      )
      act(() =>
        Array.from(container.querySelectorAll("button"))
          .find((b) => b.textContent === "Test playback")
          ?.click(),
      )
      await flush()
      expect(container.textContent).toContain("Speech generation failed (502)")
      expect(container.textContent).not.toContain("[object Object]")
    } finally {
      await cleanup()
    }
  })
  test("cloudflare STT shows account + token + model; xai TTS shows key + voice only", async () => {
    const { container, cleanup } = await renderVoice({
      providers: PROVIDERS,
      stt: {
        provider: "cloudflare-stt",
        accountId: "a".repeat(32),
        model: "@cf/deepgram/nova-3",
        hasKey: true,
        keySource: "setup",
      },
      tts: {
        provider: "xai-tts",
        accountId: "",
        model: "",
        voice: "eve",
        hasKey: true,
        keySource: "setup",
      },
      language: "en",
      sttLanguage: "fr",
      ttsLanguage: "es",
    })
    try {
      const text = container.textContent ?? ""
      // Exactly one Account ID field (the Cloudflare STT side).
      expect(count(text, "Account ID")).toBe(1)
      expect(text).toContain("Using the vault key")
      expect(text).toContain("1 unsupported hidden")
      expect(container.querySelector('option[value="wrong-side"]')).toBeNull()
      expect(text).not.toContain("Unsaved")
      expect(text).toContain("STT model")
      expect(text).toContain("Deepgram Nova-3 · Real-time")
      expect(text).toContain("Whisper Large v3 Turbo · Batch")
      // xAI TTS takes no model and no account id.
      expect(text).not.toContain("TTS model")
      // The selects carry the picked provider/model ids as their values.
      const byName = (name: string) =>
        container.querySelector<HTMLInputElement>(`input[name="${name}"]`)
      expect(byName("stt-language")?.value).toBe("fr")
      expect(byName("tts-language")?.value).toBe("es")
      expect(byName("stt-provider")?.value).toBe("cloudflare-stt")
      expect(container.querySelector("select")?.value).toBe(
        "@cf/deepgram/nova-3",
      )
      expect(byName("tts-provider")?.value).toBe("xai-tts")
      expect(container.querySelectorAll("select")).toHaveLength(1)
      expect(byName("tts-voice")?.value).toBe("eve")
    } finally {
      await cleanup()
    }
  })

  test("melotts has no voice select; aura-1 speakers appear with its model", async () => {
    const melotts = await renderVoice({
      providers: PROVIDERS,
      stt: { provider: "", accountId: "", model: "", hasKey: false },
      tts: {
        provider: "cloudflare-tts",
        accountId: "a".repeat(32),
        model: "@cf/myshell-ai/melotts",
        voice: "",
        hasKey: true,
        keySource: "setup",
      },
      language: "en",
    })
    try {
      const inputs = [...melotts.container.querySelectorAll("input")]
      const names = inputs.map((input) => input.getAttribute("name"))
      expect(melotts.container.querySelector("select")?.value).toBe(
        "@cf/myshell-ai/melotts",
      )
      expect(melotts.container.textContent).toContain("MeloTTS has retired")
      expect(names).not.toContain("tts-voice")
      const select = melotts.container.querySelector("select")!
      act(() => {
        select.value = "@cf/new/voice-en"
        select.dispatchEvent(new Event("change", { bubbles: true }))
      })
      expect(melotts.container.querySelector<HTMLInputElement>('input[name="tts-voice"]')?.value).toBe("river")
      expect(melotts.container.querySelector("select")?.textContent).not.toContain(" · Batch")
    } finally {
      await melotts.cleanup()
    }

    const aura = await renderVoice({
      providers: PROVIDERS,
      stt: { provider: "", accountId: "", model: "", hasKey: false },
      tts: {
        provider: "cloudflare-tts",
        accountId: "a".repeat(32),
        model: "@cf/deepgram/aura-1",
        voice: "angus",
        hasKey: true,
        keySource: "setup",
      },
      language: "en",
    })
    try {
      const inputs = [...aura.container.querySelectorAll("input")]
      const names = inputs.map((input) => input.getAttribute("name"))
      expect(names).toContain("tts-voice")
      // Nothing selected on the STT side renders no credential fields there.
      expect(aura.container.textContent).not.toContain("STT model")
    } finally {
      await aura.cleanup()
    }
  })
})
