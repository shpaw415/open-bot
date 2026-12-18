import { GlobalRegistrator } from "@happy-dom/global-registrator"

if (!GlobalRegistrator.isRegistered)
  GlobalRegistrator.register({ url: "http://localhost/" })
;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true

import { describe, expect, test } from "bun:test"
import { act, StrictMode } from "react"
import { createRoot } from "react-dom/client"
import { TeamVoiceFields } from "./admin/TeamVoiceFields"
import type { VoiceSpec } from "./voice-catalog"

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function flush(ms = 20) {
  await act(async () => {
    await sleep(ms)
  })
}

const PROVIDERS: VoiceSpec[] = [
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
      { id: "@cf/deepgram/nova-3", label: "Deepgram Nova-3", streaming: "segments" },
    ],
    defaultModel: "@cf/openai/whisper-large-v3-turbo",
    voices: null,
    defaultVoice: "",
  },
  {
    id: "xai-stt",
    label: "xAI (Grok Voice Transcribe)",
    kind: "stt",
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
    models: [
      { id: "grok-voice-transcribe-2.0", label: "Grok Voice Transcribe 2.0" },
    ],
    defaultModel: "grok-voice-transcribe-2.0",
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
    voices: { options: [{ id: "eve", label: "Eve" }], allowCustom: true },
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
      { id: "@cf/deepgram/aura-1", label: "Deepgram Aura 1" },
    ],
    defaultModel: "@cf/myshell-ai/melotts",
    voices: null,
    defaultVoice: "",
  },
]

async function renderFields(
  values: Record<string, string>,
  secrets?: Record<string, boolean>,
) {
  const changes: [string, string][] = []
  const original = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const stt = String(input).includes(
      "scope=team&kind=stt&provider=cloudflare-stt",
    )
    return Response.json({
      status: "live",
      updatedAt: null,
      source: stt ? "saved" : "vault",
      hasVaultKey: stt,
      models: [{ id: "@cf/deepgram/nova-3" }, { id: "unrelated" }],
    })
  }) as typeof fetch
  const container = document.createElement("div")
  document.body.appendChild(container)
  const root = createRoot(container)
  act(() => {
    root.render(
      <StrictMode>
        <TeamVoiceFields
          providers={PROVIDERS}
          values={values}
          secrets={secrets}
          onChange={(field, value) => changes.push([field, value])}
        />
      </StrictMode>,
    )
  })
  await flush()
  return {
    container,
    changes,
    cleanup: async () => {
      globalThis.fetch = original
      act(() => root.unmount())
      container.remove()
      await flush(5)
    },
  }
}

const count = (text: string, needle: string) => text.split(needle).length - 1

describe("TeamVoiceFields — admin team voice is provider-aware", () => {
  test("editing the saved STT override never unlocks or clears TTS", async () => {
    const { container, changes, cleanup } = await renderFields(
      { sttProvider: "cloudflare-stt", ttsProvider: "xai-tts" },
      { sttApiKey: true },
    )
    try {
      const [stt, tts] = container.querySelectorAll<HTMLInputElement>('input[type="password"]')
      const toggle = container.querySelector<HTMLInputElement>('input[type="checkbox"]')!
      expect(container.textContent).toContain("saved override")
      expect(stt.disabled).toBe(true)
      act(() => toggle.click())
      expect(stt.disabled).toBe(false)
      expect(tts.disabled).toBe(true)
      act(() => toggle.click())
      expect(stt.disabled).toBe(true)
      expect(changes).toEqual([["sttApiKey", ""]])
    } finally {
      await cleanup()
    }
  })
  test("cloudflare STT shows account + token + model; xai TTS shows key only", async () => {
    const { container, cleanup } = await renderFields(
      {
        sttProvider: "cloudflare-stt",
        sttAccountId: "a".repeat(32),
        sttApiKey: "",
        sttModel: "@cf/deepgram/nova-3",
        ttsProvider: "xai-tts",
        ttsAccountId: "",
        ttsApiKey: "",
        ttsModel: "",
      },
      { sttApiKey: true, ttsApiKey: true },
    )
    try {
      const text = container.textContent ?? ""
      expect(count(text, "Account ID")).toBe(1)
      expect(text).toContain("STT model")
      expect(text).toContain("Deepgram Nova-3 · Live segments")
      expect(text).toContain("1 unsupported hidden")
      expect(text).not.toContain("Custom")
      // xAI TTS takes no model and no account id; voice stays per-user, so
      // no voice select exists in the shared overlay either.
      expect(text).not.toContain("TTS model")
      const byName = (name: string) =>
        container.querySelector<HTMLInputElement>(`input[name="${name}"]`)
      expect(byName("team-voice-stt-provider")?.value).toBe("cloudflare-stt")
      expect(container.querySelector("select")?.value).toBe(
        "@cf/deepgram/nova-3",
      )
      expect(byName("team-voice-tts-provider")?.value).toBe("xai-tts")
      expect(container.querySelectorAll("select")).toHaveLength(1)
      // Per-side secret markers: STT key stored, TTS key not.
      const passwordInputs = [
        ...container.querySelectorAll<HTMLInputElement>(
          'input[type="password"]',
        ),
      ]
      expect(passwordInputs.map((input) => input.placeholder)).toEqual([
        "(stored — leave blank to keep)",
        "(blank uses team vault key)",
      ])
    } finally {
      await cleanup()
    }
  })

  test("vault-supplied Cloudflare credentials label both fields clearly and show inventory failure reasons", async () => {
    const original = globalThis.fetch
    globalThis.fetch = Object.assign(
      async () =>
        Response.json({
          status: "failed",
          error: "forbidden",
          updatedAt: null,
          source: "vault",
          hasVaultKey: true,
          hasAccountId: true,
          models: [],
        }),
      { preconnect: original.preconnect },
    )
    const container = document.createElement("div")
    document.body.appendChild(container)
    const root = createRoot(container)
    try {
      act(() => {
        root.render(
          <StrictMode>
            <TeamVoiceFields
              providers={PROVIDERS}
              values={{
                sttProvider: "cloudflare-stt",
                sttAccountId: "",
                sttApiKey: "",
                sttModel: "@cf/openai/whisper-large-v3-turbo",
                ttsProvider: "",
                ttsAccountId: "",
                ttsApiKey: "",
                ttsModel: "",
              }}
              onChange={() => {}}
            />
          </StrictMode>,
        )
      })
      await flush()
      const text = container.textContent ?? ""
      expect(text).toContain("Account ID (from team vault)")
      expect(text).toContain("API token (using team vault key)")
      expect(text).toContain("Refresh failed (key lacks model-list permission)")
      expect(text).toContain("Using built-in list")

      const toggle = container.querySelector<HTMLInputElement>(
        'input[type="checkbox"]',
      )!
      act(() => toggle.click())
      await flush()
      const unlocked = container.textContent ?? ""
      expect(unlocked).toContain(
        "Account ID (optional override — blank uses team vault)",
      )
      expect(unlocked).toContain(
        "Leave blank to use the Account ID from Shared keys",
      )
    } finally {
      globalThis.fetch = original
      act(() => root.unmount())
      container.remove()
      await flush(5)
    }
  })

  test("legacy overlay ids and the retired whisper model display canonical", async () => {
    const { container, cleanup } = await renderFields({
      sttProvider: "workers-ai-stt",
      sttAccountId: "",
      sttApiKey: "",
      sttModel: "@cf/openai/whisper",
      ttsProvider: "",
      ttsAccountId: "",
      ttsApiKey: "",
      ttsModel: "",
    })
    try {
      const byName = (name: string) =>
        container.querySelector<HTMLInputElement>(`input[name="${name}"]`)
      expect(byName("team-voice-stt-provider")?.value).toBe("cloudflare-stt")
      expect(container.querySelector("select")?.value).toBe(
        "@cf/openai/whisper-large-v3-turbo",
      )
      // Unset TTS side renders only its provider select.
      expect(container.querySelectorAll("select")).toHaveLength(1)
      expect(container.querySelectorAll('input[type="password"]').length).toBe(
        1,
      )
    } finally {
      await cleanup()
    }
  })
})
