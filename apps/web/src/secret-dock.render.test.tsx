import { GlobalRegistrator } from "@happy-dom/global-registrator"

// Only unregister a DOM this file registered: bun orders test files by size,
// and a DOM left registered fails the server-rendering file after this one.
const registeredHere = !GlobalRegistrator.isRegistered
if (registeredHere) GlobalRegistrator.register({ url: "http://localhost/" })
;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true

import { afterAll, afterEach, describe, expect, test } from "bun:test"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { SecretCard } from "./SecretDock"
import { DashboardTextProvider } from "./dashboard-language"
import { trustedClick, trustedSubmit } from "./test-trusted"

// The dock refuses its input outside a secure top-level context; localhost in
// happy-dom is not reported secure, so the test pins the secure path. The
// override stays configurable and is restored, so a later file can swap it.
const secureContext = Object.getOwnPropertyDescriptor(window, "isSecureContext")
Object.defineProperty(window, "isSecureContext", {
  value: true,
  configurable: true,
})

/**
 * A plugin.store request renders a card that names the plugin surface it
 * writes into and never pretends to be an API dispatch — the submit button
 * says the value is saved into the plugin's own configuration.
 */

const roots: { root: Root; container: HTMLElement }[] = []
const mount = async (element: React.ReactNode) => {
  const container = document.createElement("div")
  document.body.append(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(element)
  })
  return container
}

afterEach(() => {
  for (const { root, container } of roots) {
    act(() => root.unmount())
    container.remove()
  }
  roots.length = 0
  document.body.innerHTML = ""
})

afterAll(() => {
  if (secureContext)
    Object.defineProperty(window, "isSecureContext", secureContext)
  if (registeredHere) GlobalRegistrator.unregister()
})

const pluginCard = {
  id: "sr_1",
  sessionId: "ses_1",
  label: "Weather Pro · vault key",
  action: "Save API key for Weather Pro (weather-key)",
  url: "plugin/weather-pro/weather-key",
  method: "POST",
  status: "pending",
  expiresAt: Date.now() + 600000,
  plugin: {
    target: {
      pluginId: "weather-pro",
      pluginName: "Weather Pro",
      kind: "vault" as const,
      key: "weather-key",
    },
  },
}
const apiCard = {
  id: "sr_2",
  sessionId: "ses_1",
  label: "API: inventory / READ_KEY",
  action: "Send application token once",
  url: "https://inventory.example.org/api",
  method: "GET",
  status: "pending",
  expiresAt: Date.now() + 600000,
  vault: {
    mode: "use" as const,
    slot: { target: "api/inventory/READ_KEY" },
  },
}

test("application automation validates scope and resets consent and token between requests", async () => {
  const bodies: unknown[] = []
  const original = globalThis.fetch
  globalThis.fetch = (async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)))
    return Response.json({})
  }) as typeof fetch
  const render = (id: string) => (
    <SecretCard
      refresh={() => {}}
      dismiss={() => {}}
      card={{
        ...apiCard,
        id,
        vault: {
          mode: "store",
          slot: {
            ...apiCard.vault.slot,
            binding: {
              destination: apiCard.url,
              method: "GET",
              expiresAt: apiCard.expiresAt,
              automation: { parameters: ["old"], fields: [] },
            },
          },
        },
      }}
    />
  )
  try {
    const view = await mount(render("first"))
    const input = (name: string) =>
      view.querySelector<HTMLInputElement>(`[name=${name}]`)!
    const token = () =>
      view.querySelector<HTMLInputElement>("input[type=password]")!
    const submit = () =>
      act(async () => {
        trustedSubmit(view.querySelector("form")!)
      })
    expect(input("automatic").checked).toBe(false)
    await act(async () => input("automatic").click())
    expect(view.textContent).toContain("All desktop processes")
    await act(async () => input("untilRevoked").click())
    token().value = "synthetic"
    input("parameters").value = "city, units"
    for (const bad of [
      "current.*",
      "a.b.c.d.e.f.g",
      Array(33).fill("a").join(","),
    ]) {
      input("fields").value = bad
      await submit()
      expect(view.querySelector("[role=alert]")).toBeTruthy()
    }
    input("fields").value = "current.temp_c"
    await submit()
    expect(bodies).toEqual([
      {
        sessionId: "ses_1",
        token: "synthetic",
        automation: {
          parameters: ["city", "units"],
          fields: ["current.temp_c"],
          maxUses: 1,
          untilRevoked: true,
        },
      },
    ])
    token().value = "stale"
    await act(async () => roots[0].root.render(render("second")))
    expect(token().value).toBe("")
    expect(input("automatic").checked).toBe(false)
    token().value = "manual"
    await submit()
    expect(bodies[1]).toEqual({ sessionId: "ses_1", token: "manual" })
  } finally {
    globalThis.fetch = original
  }
})

describe("SecretDock plugin card", () => {
  test("browser approvals explain private recovery without soliciting credentials", async () => {
    for (const base of ["fr", "en"]) {
      for (const status of ["browser-approved", "cancelled", "declined", "expired"]) {
        const card = {
          ...pluginCard, status,
          plugin: { ...pluginCard.plugin, keySite: "https://example.test" },
        }
        const view = await mount(
          <DashboardTextProvider base={base}>
            <SecretCard card={card} refresh={() => {}} dismiss={() => {}} />
          </DashboardTextProvider>,
        )
        expect(view.textContent).toContain(base === "fr" ? "nouvelle carte de saisie privée" : "new private entry card")
        expect(view.querySelector("input")).toBeNull()
      }
    }
  })
  test("shared Chrome is a distinct trusted click with a warning and no token", async () => {
    const posts: unknown[] = []
    const original = globalThis.fetch
    globalThis.fetch = (async (url, init) => {
      posts.push([String(url), JSON.parse(String(init?.body))])
      return Response.json({})
    }) as typeof fetch
    try {
      const keySite = "https://console.weather.test"
      const card = { ...pluginCard, plugin: { ...pluginCard.plugin, keySite } }
      const view = await mount(
        <SecretCard card={card} refresh={() => {}} dismiss={() => {}} />,
      )
      expect(view.textContent).toContain("less secure")
      expect(view.textContent).toContain("other apps")
      expect(view.textContent).toContain(keySite)
      expect(view.textContent).toContain("Save to plugin")
      expect(view.textContent).not.toContain("never sees the value")
      const button = [...view.querySelectorAll("button")].find((b) =>
        b.textContent?.includes("get one API key"),
      )!
      const input = view.querySelector("input")!
      const warning = document.getElementById(
        button.getAttribute("aria-describedby")!,
      )
      expect(warning?.textContent).toContain("less secure")
      expect(warning?.textContent).toContain("Other plugins")
      await act(async () => button.click())
      input.value = "private"
      await act(async () => trustedClick(button))
      expect(posts).toHaveLength(0)
      input.value = ""
      await act(async () => trustedClick(button))
      expect(posts).toEqual([
        [
          "/api/secrets/requests/sr_1/browser",
          { sessionId: "ses_1", origin: keySite },
        ],
      ])
    } finally {
      globalThis.fetch = original
    }
  })
  test("the owner can cancel a pending Chrome save without entering a key", async () => {
    const original = globalThis.fetch
    const posts: unknown[] = []
    globalThis.fetch = (async (url, init) => {
      posts.push([String(url), JSON.parse(String(init?.body))])
      return Response.json({})
    }) as typeof fetch
    try {
      const card = {
        ...pluginCard,
        status: "browser-approved",
        plugin: { ...pluginCard.plugin, keySite: "https://example.test" },
      }
      const view = await mount(
        <SecretCard card={card} refresh={() => {}} dismiss={() => {}} />,
      )
      expect(view.textContent).toContain(
        new Date(card.expiresAt).toLocaleTimeString("fr-CA"),
      )
      expect(view.textContent).toContain("Cancel key save")
      expect(view.querySelector("input")).toBeNull()
      await act(async () => trustedClick(view.querySelector("button")!))
      expect(posts).toEqual([
        ["/api/secrets/requests/sr_1/decline", { sessionId: "ses_1" }],
      ])
    } finally {
      globalThis.fetch = original
    }
  })
  test("names the plugin surface and the save button", async () => {
    const view = await mount(
      <SecretCard card={pluginCard} refresh={() => {}} dismiss={() => {}} />,
    )
    expect(view.textContent).toContain("Saving into:")
    expect(view.textContent).toContain("weather-pro · vault key weather-key")
    expect(view.textContent).toContain("account-wide vault key")
    expect(view.textContent).not.toContain("get one API key")
    const input = view.querySelector("input")
    expect(input?.getAttribute("aria-label")).toBe("Weather Pro · vault key")
    expect(view.textContent?.includes("Approve redeploy")).toBe(false)
  })
  test("API cards keep their dispatch wording", async () => {
    const view = await mount(
      <SecretCard card={apiCard} refresh={() => {}} dismiss={() => {}} />,
    )
    expect(view.textContent).toContain("GET https://inventory.example.org/api")
    expect(view.textContent).toContain("Use api/inventory/READ_KEY once")
    expect(view.textContent).not.toContain("Save to plugin")
  })
  test("submit posts the token once to the plugin card", async () => {
    const bodies: unknown[] = []
    const realFetch = globalThis.fetch
    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)))
      return new Response(
        JSON.stringify({ ...pluginCard, status: "accepted" }),
        {
          status: 200,
        },
      )
    }) as typeof fetch
    try {
      const view = await mount(
        <SecretCard card={pluginCard} refresh={() => {}} dismiss={() => {}} />,
      )
      const input = view.querySelector("input")
      expect(input).not.toBeNull()
      await act(async () => {
        if (input) input.value = "synthetic_plugin_value"
      })
      const form = view.querySelector("form")
      expect(form).not.toBeNull()
      await act(async () => {
        if (form) trustedSubmit(form)
        await new Promise((r) => setTimeout(r, 20))
      })
      expect(bodies).toEqual([
        { sessionId: "ses_1", token: "synthetic_plugin_value" },
      ])
      // The dock never reflects the token anywhere in its own DOM.
      expect(view.textContent).not.toContain("synthetic_plugin_value")
    } finally {
      globalThis.fetch = realFetch
    }
  })
})

describe("SecretDock git grant card", () => {
  const gitReadCard = {
    id: "sr_git_1",
    sessionId: "ses_1",
    label: "GitHub token",
    action: "Authorize git read (clone/fetch/pull) for acme/private-repo",
    url: "https://github.com/acme/private-repo.git",
    method: "GET",
    status: "pending",
    expiresAt: Date.now() + 600000,
    vault: {
      mode: "use" as const,
      slot: { target: "api/github/GITHUB_TOKEN" },
    },
    git: {
      repo: "acme/private-repo",
      mode: "read" as const,
      leaseDurations: [900, 3600, 14400],
    },
  }

  test("defaults to one-shot approval and lets owner opt into a time-bounded lease", async () => {
    const bodies: unknown[] = []
    const realFetch = globalThis.fetch
    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)))
      return new Response(
        JSON.stringify({ ...gitReadCard, status: "accepted" }),
        { status: 200 },
      )
    }) as typeof fetch
    try {
      const view = await mount(
        <SecretCard card={gitReadCard} refresh={() => {}} dismiss={() => {}} />,
      )
      expect(view.textContent).toContain("Git read:")
      expect(view.textContent).toContain("https://github.com/acme/private-repo.git")
      expect(view.textContent).toContain("Approve git read once")
      // No password input for linked vault git operations
      expect(view.querySelector('input[type="password"]')).toBeNull()

      const form = view.querySelector("form")
      expect(form).not.toBeNull()
      await act(async () => {
        if (form) trustedSubmit(form)
        await new Promise((r) => setTimeout(r, 20))
      })
      expect(bodies[0]).toEqual({ sessionId: "ses_1" })

      // Opt into a time-bounded lease
      const checkbox = view.querySelector<HTMLInputElement>('input[name="gitLease"]')
      expect(checkbox).not.toBeNull()
      await act(async () => {
        checkbox?.click()
      })
      expect(view.textContent).toContain("Approve git read lease")
      expect(view.textContent).toContain("raw GitHub token never leaves the vault")

      const select = view.querySelector<HTMLSelectElement>(
        'select[name="gitLeaseDuration"]',
      )
      expect(select).not.toBeNull()
      await act(async () => {
        if (!select) return
        select.value = "14400"
        select.dispatchEvent(new Event("change", { bubbles: true }))
      })
      expect(select?.value).toBe("14400")

      await act(async () => {
        if (form) trustedSubmit(form)
        await new Promise((r) => setTimeout(r, 20))
      })
      expect(bodies[1]).toEqual({
        sessionId: "ses_1",
        gitLease: { durationSeconds: 14400 },
      })
    } finally {
      globalThis.fetch = realFetch
    }
  })
})

test("provider cards disclose the scope, clear both fields and bind a trusted submission to that target", async () => {
  const bodies: unknown[] = []
  const original = globalThis.fetch
  globalThis.fetch = (async (url, init) => {
    expect(String(url)).toBe("/api/secrets/requests/sr_voice/submit")
    bodies.push(JSON.parse(String(init?.body)))
    return Response.json({})
  }) as typeof fetch
  const render = (scope: "voice" | "keys") => (
    <SecretCard
      refresh={() => {}}
      dismiss={() => {}}
      card={{
        id: "sr_" + scope,
        sessionId: "ses_1",
        label: "Cloudflare",
        action: "Save",
        method: "POST",
        url: scope + "/cloudflare",
        status: "pending",
        expiresAt: Date.now() + 600000,
        provider: {
          target:
            scope === "voice" ? "voice/cloudflare-stt" : "keys/cloudflare",
          scope,
          account: true,
          configured: false,
        },
      }}
    />
  )
  try {
    const view = await mount(render("voice"))
    expect(view.querySelector("[data-ob-ui-protected]")).toBeTruthy()
    expect(view.textContent).toContain("Save voice settings")
    expect(view.textContent).not.toContain("redeploy")
    const field = view.querySelector<HTMLInputElement>("input[type=password]")!
    const account = view.querySelector<HTMLInputElement>(
      "[aria-label='Cloudflare account ID']",
    )!
    const form = view.querySelector("form")!
    account.value = "a".repeat(32)
    field.value = "synthetic_secret_token"
    await act(async () => {
      form.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      )
    })
    expect(bodies).toHaveLength(0)
    await act(async () => trustedSubmit(form))
    expect(field.value).toBe("")
    expect(account.value).toBe("")
    expect(bodies).toEqual([
      {
        sessionId: "ses_1",
        providerTarget: "voice/cloudflare-stt",
        token: "synthetic_secret_token",
        accountId: "a".repeat(32),
      },
    ])
    await act(async () => roots[0].root.render(render("keys")))
    expect(view.textContent).toContain("including the agent")
    expect(view.textContent).toContain("Save to API Keys")
  } finally {
    globalThis.fetch = original
  }
})

test("chat approvals show scope and destination without collecting credentials", async () => {
  const bodies: unknown[] = []
  const original = globalThis.fetch
  globalThis.fetch = (async (_, init) => {
    bodies.push(JSON.parse(String(init?.body)))
    return Response.json({})
  }) as typeof fetch
  try {
    for (const scope of ["thread", "default"] as const) {
      const view = await mount(
        <SecretCard
          refresh={() => {}}
          dismiss={() => {}}
          card={{
            id: "sr_chat",
            sessionId: "ses_chat",
            label: "Chat model",
            action: "Switch",
            method: "POST",
            url: "openrouter/vendor/model",
            status: "pending",
            expiresAt: Date.now() + 600000,
            chat: { scope, providerID: "openrouter", modelID: "vendor/model" },
          }}
        />,
      )
      expect(view.textContent).toContain("openrouter/vendor/model")
      expect(view.textContent).toContain("conversation history")
      expect(view.textContent).toContain(
        scope === "thread" ? "Switch this chat" : "Set chat default",
      )
      expect(view.querySelector("input")).toBeNull()
      await act(async () => trustedSubmit(view.querySelector("form")!))
      expect(bodies.at(-1)).toEqual({
        sessionId: "ses_chat",
        providerTarget: "openrouter/vendor/model",
        chatScope: scope,
      })
    }
  } finally {
    globalThis.fetch = original
  }
})

test("speech approval binds the service and model and only collects a missing key", async () => {
  const bodies: unknown[] = []
  const original = globalThis.fetch
  globalThis.fetch = (async (_, init) => {
    bodies.push(JSON.parse(String(init?.body)))
    return Response.json({})
  }) as typeof fetch
  try {
    for (const modelKind of ["stt", "tts"] as const) {
      const configured = modelKind === "tts"
      const target = configured
        ? "tts/openai-tts/tts-1"
        : "stt/openai-stt/whisper-1"
      const view = await mount(
        <SecretCard
          refresh={() => {}}
          dismiss={() => {}}
          card={{
            id: "sr_" + modelKind,
            sessionId: "ses_speech",
            label: "Speech model",
            action: "Set account model",
            method: "POST",
            url: target,
            status: "pending",
            expiresAt: Date.now() + 600000,
            provider: {
              scope: "voice",
              modelKind,
              target,
              configured,
              account: false,
            },
          }}
        />,
      )
      expect(view.textContent).toContain(target)
      expect(view.textContent).toContain("Set speech model")
      expect(view.textContent).toContain(
        configured ? "send text" : "send audio",
      )
      const field = view.querySelector<HTMLInputElement>("input[type=password]")
      if (configured) expect(field).toBeNull()
      else field!.value = "synthetic_speech_credential"
      await act(async () => trustedSubmit(view.querySelector("form")!))
      expect(bodies.at(-1)).toEqual({
        sessionId: "ses_speech",
        providerTarget: target,
        modelKind,
        ...(!configured && { token: "synthetic_speech_credential" }),
      })
      if (field) expect(field.value).toBe("")
    }
  } finally {
    globalThis.fetch = original
  }
})

test("playback voice approval binds the preset or collects a private custom ID without requesting a key", async () => {
  const bodies: unknown[] = []
  const original = globalThis.fetch
  globalThis.fetch = (async (_, init) => {
    bodies.push(JSON.parse(String(init?.body)))
    return Response.json({})
  }) as typeof fetch
  try {
    for (const speaker of ["eve", "--custom"]) {
      const custom = speaker === "--custom"
      const view = await mount(
        <SecretCard
          refresh={() => {}}
          dismiss={() => {}}
          card={{
            id: "sr_voice",
            sessionId: "ses_speech",
            label: "Playback voice",
            action: custom ? "Enter a private voice ID" : "Use eve for playback",
            method: "POST",
            url: "xai-tts",
            status: "pending",
            expiresAt: Date.now() + 600000,
            provider: {
              scope: "voice",
              speaker,
              target: "xai-tts",
              configured: true,
              account: false,
            },
          }}
        />,
      )
      expect(view.textContent).toContain("Set playback voice")
      expect(view.textContent).toContain("xai-tts")
      const field = view.querySelector<HTMLInputElement>("input")
      if (custom) {
        expect(field?.placeholder).toBe("Custom voice ID")
        expect(field?.type).toBe("password")
        field!.value = "private-voice"
      } else {
        expect(view.textContent).toContain("eve")
        expect(field).toBeNull()
      }
      await act(async () => trustedSubmit(view.querySelector("form")!))
      expect(bodies.at(-1)).toEqual({
        sessionId: "ses_speech",
        providerTarget: "xai-tts",
        speaker,
        ...(custom && { customVoice: "private-voice" }),
      })
      if (field) expect(field.value).toBe("")
    }
  } finally {
    globalThis.fetch = original
  }
})

test("speech language approval has no credential field and sends only the reviewed language and session", async () => {
  const bodies: unknown[] = []
  const original = globalThis.fetch
  globalThis.fetch = (async (_, init) => {
    bodies.push(JSON.parse(String(init?.body)))
    return Response.json({})
  }) as typeof fetch
  try {
    const view = await mount(
      <SecretCard
        refresh={() => {}}
        dismiss={() => {}}
        card={{
          id: "sr_lang",
          sessionId: "ses_lang",
          speechLanguage: "fr",
          label: "Speech language",
          action: "Use French for transcription and playback where supported.",
          method: "POST",
          url: "fr",
          status: "pending",
          expiresAt: Date.now() + 600000,
        }}
      />,
    )
    expect(view.textContent).toContain("French")
    expect(view.textContent).toContain("Set speech language")
    expect(view.textContent).toContain("across your account")
    expect(view.querySelector("input")).toBeNull()
    const form = view.querySelector("form")!
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }))
    })
    expect(bodies).toHaveLength(0)
    await act(async () => trustedSubmit(form))
    expect(bodies).toEqual([{ sessionId: "ses_lang", speechLanguage: "fr" }])
  } finally {
    globalThis.fetch = original
  }
})

function speechTestCard(kind: "stt" | "tts", status = "pending") {
  return (
    <SecretCard
      refresh={() => {}}
      dismiss={() => {}}
      card={{
        id: "sr_test",
        sessionId: "ses_test",
        speechTest: kind,
        label: kind === "stt" ? "Test microphone" : "Test playback",
        action: "Test once",
        method: "POST",
        url: "openai-" + kind + "/model",
        status,
        expiresAt: Date.now() + 600000,
      }}
    />
  )
}

test("playback requires a trusted gesture, sends no text and retains the private sample across the status update", async () => {
  const original = globalThis.fetch
  const requests: RequestInit[] = []
  const revoke = URL.revokeObjectURL
  const revoked: string[] = []
  URL.revokeObjectURL = (url) => {
    revoked.push(url)
    revoke.call(URL, url)
  }
  globalThis.fetch = (async (_, init) => {
    requests.push(init!)
    return new Response("ID3-private", {
      headers: { "content-type": "audio/mpeg" },
    })
  }) as typeof fetch
  try {
    const view = await mount(speechTestCard("tts"))
    expect(view.textContent).toContain("charges")
    expect(view.querySelector("input")).toBeNull()
    const form = view.querySelector("form")!
    await act(async () => {
      form.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      )
    })
    expect(requests).toHaveLength(0)
    await act(async () => trustedSubmit(form))
    expect(requests).toHaveLength(1)
    expect(requests[0].body).toBeUndefined()
    expect(requests[0].headers).toMatchObject({
      "X-Open-Bot-Session": "ses_test",
      "X-Open-Bot-Speech-Test": "tts",
    })
    await act(async () =>
      roots[0].root.render(speechTestCard("tts", "accepted")),
    )
    const player = view.querySelector("audio")!
    expect(player.controls).toBe(true)
    expect(player.autoplay).toBe(false)
    const src = player.src
    await act(async () => roots[0].root.render(null))
    expect(revoked).toContain(src)
  } finally {
    globalThis.fetch = original
    URL.revokeObjectURL = revoke
  }
})

test("microphone approval sends one recording, stops the track and displays the transcript only in the submitting tab", async () => {
  const devices = Object.getOwnPropertyDescriptor(navigator, "mediaDevices")
  const recorder = Object.getOwnPropertyDescriptor(globalThis, "MediaRecorder")
  const original = globalThis.fetch
  let stopped = 0
  let starts = 0
  const uploads: RequestInit[] = []
  try {
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: async () => {
          starts++
          return { getTracks: () => [{ stop: () => stopped++ }] }
        },
      },
    })
    Object.defineProperty(globalThis, "MediaRecorder", {
      configurable: true,
      value: class {
        mimeType = "audio/webm"
        ondataavailable!: (evt: { data: Blob }) => void
        onstop!: () => void
        start() {
          queueMicrotask(() => {
            this.ondataavailable({ data: new Blob(["private mic"]) })
            this.onstop()
          })
        }
      },
    })
    globalThis.fetch = (async (_, init) => {
      uploads.push(init!)
      return Response.json({ text: "private transcript" })
    }) as typeof fetch
    const view = await mount(speechTestCard("stt"))
    expect(starts).toBe(0)
    await act(async () => trustedSubmit(view.querySelector("form")!))
    expect(starts).toBe(1)
    expect(stopped).toBe(1)
    expect(uploads).toHaveLength(1)
    expect(await (uploads[0].body as Blob).text()).toBe("private mic")
    expect(uploads[0].headers).toMatchObject({
      "X-Open-Bot-Speech-Test": "stt",
      "Content-Type": "audio/webm",
    })
    expect(view.textContent).toContain("private transcript")
    const other = await mount(speechTestCard("stt", "accepted"))
    expect(other.textContent).not.toContain("private transcript")
  } finally {
    globalThis.fetch = original
    if (devices) Object.defineProperty(navigator, "mediaDevices", devices)
    else Reflect.deleteProperty(navigator, "mediaDevices")
    if (recorder) Object.defineProperty(globalThis, "MediaRecorder", recorder)
    else Reflect.deleteProperty(globalThis, "MediaRecorder")
  }
})
