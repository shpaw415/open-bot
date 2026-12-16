import { afterAll, expect, spyOn, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { act } from "react"
import { friendlyLinkLabel, rankAuthLinks } from "./provider-brands"

const own = !GlobalRegistrator.isRegistered
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
if (own) GlobalRegistrator.register({ url: "http://localhost/" })
const { createRoot } = await import("react-dom/client")
const { loginPrompt, ProviderLogin } = await import("./ProviderLogin")
const { accounts, Providers } = await import("./Providers")
afterAll(async () => {
  if (own) await GlobalRegistrator.unregister()
})
const sub = {
  id: "codex",
  label: "Codex",
  installed: true,
  loggedIn: true,
  account: "person@example.com",
}
const catalog = {
  providers: { connected: ["codex"] },
  cliProviders: { available: true, items: [sub] },
}

test("subscription status overrides a keyless catalog entry", () => {
  expect(accounts(catalog)).toHaveLength(1)
  const data = {
    ...catalog,
    cliProviders: { available: true, items: [{ ...sub, loggedIn: false }] },
  }
  expect(accounts(data)[0]).toMatchObject({
    name: "ChatGPT",
    connected: false,
    featured: true,
  })
  data.cliProviders.items[0].installed = false
  expect(accounts(data)).toHaveLength(0)
})
test("distinguishes provider codes, pasted codes and keys from link values", () => {
  expect(loginPrompt("Enter this code on the page:\nABCD-1234").device).toBe(
    "ABCD-1234",
  )
  expect(
    loginPrompt("https://example.test/?code=ABCD-1234").device,
  ).toBeUndefined()
  expect(loginPrompt("Paste authorization code here:").code).toBe(true)
  expect(loginPrompt("Enter your API key").key).toBe(true)
})
test("vault override gates both API key inputs but leaves code and menu input live", async () => {
  const { Terminal } = await import("@xterm/xterm")
  await import("@xterm/addon-fit")
  const input = (data: string) => tty.input(data)
  let tty: InstanceType<typeof Terminal>
  const open = spyOn(Terminal.prototype, "open").mockImplementation(function (
    this: InstanceType<typeof Terminal>,
  ) {
    tty = this
  })
  const original = { WebSocket, fetch }
  const sent: string[] = []
  const requests: string[] = []
  let socket: Socket
  class Socket {
    readyState = 1
    onmessage!: (event: { data: Uint8Array }) => void
    constructor() {
      socket = this
    }
    send(data: Uint8Array) {
      sent.push(new TextDecoder().decode(data))
    }
    close() {}
  }
  const host = document.createElement("div")
  const root = createRoot(host)
  const screen = (text: string) =>
    act(async () => {
      socket.onmessage({ data: new TextEncoder().encode(`\x1bc${text}`) })
      await new Promise<void>((resolve) => tty.write("", resolve))
    })
  Object.assign(globalThis, {
    WebSocket: Socket,
    fetch: async (url: string) => {
      requests.push(url)
      return Response.json({
        catalog: [{ id: "openai", chatProvider: true }],
        entries: [{ slug: "openai", hasKey: true }],
      })
    },
  })
  try {
    await act(async () =>
      root.render(
        <ProviderLogin
          id={crypto.randomUUID()}
          provider="openai"
          fr={false}
          onExit={() => {}}
        />,
      ),
    )
    const field = () =>
      host.querySelector<HTMLInputElement>('input[type="password"]')
    await screen("Choose sign-in method")
    input("1")
    await screen("Paste authorization code here:")
    expect(field()?.disabled).toBe(false)
    expect(requests).toEqual([])
    await screen("Enter your API key")
    expect(requests).toEqual(["/api/keys"])
    expect(field()?.disabled).toBe(true)
    input("blocked")
    const box = host.querySelector<HTMLInputElement>('input[type="checkbox"]')
    if (!box) throw new Error("Missing override")
    await act(async () => box.click())
    expect(field()?.disabled).toBe(false)
    input("allowed")
    await act(async () => box.click())
    input("blocked again")
    await screen("Enter code:")
    input("code")
    expect(sent).toEqual(["1", "allowed", "code"])
  } finally {
    await act(async () => root.unmount())
    Object.assign(globalThis, original)
    open.mockRestore()
  }
})

async function render(
  lockedAuth: boolean,
  run: (
    click: (text: string) => Promise<void>,
    host: HTMLElement,
    requests: string[],
    picked: string[],
  ) => Promise<void>,
) {
  const original = globalThis.fetch
  const requests: string[] = []
  const picked: string[] = []
  const host = document.createElement("div")
  document.body.append(host)
  const root = createRoot(host)
  globalThis.fetch = (async (url, init) => {
    requests.push(`${init?.method ?? "GET"} ${url}`)
    if (String(url).endsWith("/models"))
      return Response.json({
        models: [
          { providerID: "other", modelID: "wrong" },
          { providerID: "codex", modelID: "chosen" },
        ],
      })
    if (String(url).endsWith("/logout")) return Response.json({ ok: false })
    return Response.json({ ...catalog, team: { lockedAuth } })
  }) as typeof fetch
  try {
    await act(async () =>
      root.render(
        <Providers language="en" onPick={(key) => picked.push(key)} />,
      ),
    )
    await run(
      async (text) => {
        const button = Array.from(host.querySelectorAll("button")).find(
          (el) => el.textContent?.trim() === text,
        )
        if (!button) throw new Error(`missing ${text}: ${host.textContent}`)
        await act(async () => button.click())
      },
      host,
      requests,
      picked,
    )
  } finally {
    globalThis.fetch = original
    await act(async () => root.unmount())
    host.remove()
  }
}
test("team members see shared accounts without edit actions", () =>
  render(true, async (_, host) => {
    expect(host.textContent).toContain("team administrator")
    expect(host.textContent).not.toContain("Manage")
    expect(host.textContent).not.toContain("Choose model")
    expect(host.textContent).toContain(sub.account)
  }))
test("connected account can jump straight to chat model selection", () =>
  render(false, async (click, host, requests, picked) => {
    await click("Choose model")
    expect(host.textContent).toContain("only to this chat")
    await click("Use in this chat")
    expect(picked).toEqual(["codex/chosen"])
    expect(requests.every((r) => r.startsWith("GET"))).toBe(true)
  }))
test("chat uses only models for the selected account without changing defaults", () =>
  render(false, async (click, host, requests, picked) => {
    await click("Manage")
    await click("Check connection")
    expect(host.textContent).not.toContain("wrong")
    await click("Use in this chat")
    expect(picked).toEqual(["codex/chosen"])
    expect(requests.every((r) => r.startsWith("GET"))).toBe(true)
  }))
test("disconnect needs confirmation and failed logout stays visible", () =>
  render(false, async (click, host, requests) => {
    await click("Manage")
    await click("Disconnect")
    expect(requests.some((r) => r.includes("/logout"))).toBe(false)
    await click("Disconnect ChatGPT")
    expect(host.textContent).toContain("Could not confirm disconnection")
  }))

test("loginPrompt parses clack boxes, menus, confirms, custom prompts and avoids stale menus", () => {
  // Boxed clack API key prompt with trailing box-drawing lines
  expect(
    loginPrompt("◇  Provider: openai\n│\n◆  Enter your API key\n│  _\n└").key,
  ).toBe(true)

  // Clack radio menu containing "Manually enter API key" must be choices, NOT key
  const clackMenu = loginPrompt(
    "◆  Select login method\n│  ● ChatGPT Plus/Pro\n│  ○ Manually enter API key\n└",
  )
  expect(clackMenu.key).toBe(false)
  expect(clackMenu.choices?.question).toBe("Select login method")
  expect(clackMenu.choices?.items).toEqual([
    { label: "ChatGPT Plus/Pro", active: true, send: "\r" },
    { label: "Manually enter API key", active: false, send: "\x1b[B\r" },
  ])

  // Arrow menu disappears once scrolled above new progress output
  const staleMenu = loginPrompt(
    "Select login method\n❯ Claude subscription\n  Anthropic Console\nOpening browser...\nWaiting for authentication...",
  )
  expect(staleMenu.choices).toBeUndefined()

  // Numbered choice menu vs numbered device-code instructions
  const numbered = loginPrompt(
    "Choose a login method:\n1. Sign in with ChatGPT\n2. Use API key",
  )
  expect(numbered.choices?.items.map((i) => i.send)).toEqual(["1\r", "2\r"])

  const instructions = loginPrompt(
    "1. Open https://auth.openai.com/codex/device\n2. Enter code ABCD-1234",
  )
  expect(instructions.device).toBe("ABCD-1234")
  expect(instructions.choices).toBeUndefined()

  // Press-Enter and Y/n confirmations
  expect(
    loginPrompt("Ready to continue?\nPress Enter to continue").confirm,
  ).toEqual({
    kind: "enter",
    label: "Press Enter to continue",
  })
  expect(loginPrompt("Trust this workspace? (Y/n)").confirm).toEqual({
    kind: "yesno",
    label: "Trust this workspace?",
    defaultYes: true,
  })

  // Custom CLI prompt for niche providers
  expect(
    loginPrompt("◆  Enter your Azure resource name\n│  _\n└").customPrompt,
  ).toEqual({ label: "Enter your Azure resource name" })
})

test("rankAuthLinks prioritizes real sign-in URLs over docs links and uses friendly labels", () => {
  const ranked = rankAuthLinks([
    "https://accounts.google.com/o/oauth2/v2/auth?client_id=1",
    "https://docs.example.com/help/login-guide",
  ])
  expect(ranked[0]).toBe(
    "https://accounts.google.com/o/oauth2/v2/auth?client_id=1",
  )
  expect(
    friendlyLinkLabel(ranked[0] ?? "", "antigravity", "Google Gemini", false),
  ).toBe("Sign in with Google")
  expect(
    friendlyLinkLabel(
      "https://auth.openai.com/codex/device",
      "codex",
      "ChatGPT",
      true,
    ),
  ).toBe("Se connecter avec ChatGPT")
})

test("ProviderLogin hides the console by default, converts menus to buttons, and smart-relays callback URLs", async () => {
  const { Terminal } = await import("@xterm/xterm")
  await import("@xterm/addon-fit")
  let tty: InstanceType<typeof Terminal>
  const open = spyOn(Terminal.prototype, "open").mockImplementation(function (
    this: InstanceType<typeof Terminal>,
  ) {
    tty = this
  })
  const original = { WebSocket, fetch }
  const sent: string[] = []
  const callbacks: string[] = []
  let socket: Socket
  class Socket {
    readyState = 1
    onmessage!: (event: { data: Uint8Array | string }) => void
    constructor() {
      socket = this
    }
    send(data: Uint8Array | string) {
      sent.push(
        typeof data === "string" ? data : new TextDecoder().decode(data),
      )
    }
    close() {}
  }
  const host = document.createElement("div")
  document.body.append(host)
  const root = createRoot(host)
  const screen = (text: string) =>
    act(async () => {
      socket.onmessage({ data: new TextEncoder().encode(`\x1bc${text}`) })
      await new Promise<void>((resolve) => tty.write("", resolve))
    })
  Object.assign(globalThis, {
    WebSocket: Socket,
    fetch: async (url: string, init?: RequestInit) => {
      if (String(url).endsWith("/callback")) {
        callbacks.push(String(init?.body ?? ""))
        return Response.json({ delivered: true, status: 200 })
      }
      return Response.json({ catalog: [], entries: [] })
    },
  })
  try {
    await act(async () =>
      root.render(
        <ProviderLogin
          id={crypto.randomUUID()}
          provider="antigravity"
          providerName="Google Gemini"
          fr={false}
          onExit={() => {}}
        />,
      ),
    )

    // Console stays hidden behind the offscreen parser by default
    expect(
      host.querySelector(".ob-tty-parser")?.getAttribute("aria-hidden"),
    ).toBe("true")
    expect(host.textContent).not.toContain(
      "More instructions and manual sign-in",
    )

    // CLI menu renders as clickable choice buttons
    await screen(
      "◆  Select login method\n│  ● Google account\n│  ○ Service account\n└",
    )
    const secondChoice = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Service account"),
    )
    if (!secondChoice) throw new Error("Missing choice button")
    await act(async () => secondChoice.click())
    expect(sent).toEqual(["\x1b[B\r"])

    // Emitting a Google sign-in URL renders a friendly button and paste-code step
    await act(async () => {
      socket.onmessage({
        data: JSON.stringify({
          op: "urls",
          urls: ["https://accounts.google.com/o/oauth2/v2/auth?x=1"],
        }),
      })
    })
    expect(host.textContent).toContain("Sign in with Google")
    expect(host.textContent).not.toContain("Open accounts.google.com")

    // Smart paste: pasting a localhost callback URL into the code field relays it
    const input = host.querySelector<HTMLInputElement>('input[type="password"]')
    if (!input) throw new Error("Missing code input")
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )?.set
      setter?.call(input, "http://localhost:1455/auth/callback?code=hello")
      input.dispatchEvent(new Event("input", { bubbles: true }))
      input.dispatchEvent(new Event("change", { bubbles: true }))
    })
    const completeBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Complete sign-in"),
    )
    if (!completeBtn) throw new Error("Missing Complete sign-in button")
    expect(completeBtn.disabled).toBe(false)
    await act(async () => completeBtn.click())
    expect(callbacks).toEqual([
      JSON.stringify({ url: "http://localhost:1455/auth/callback?code=hello" }),
    ])

    // Toggling Technical view reveals the troubleshooting panel cleanly
    const techBtn = Array.from(host.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Technical view",
    )
    if (!techBtn) throw new Error("Missing Technical view toggle")
    await act(async () => techBtn.click())
    expect(host.querySelector(".ob-login-tech-panel")).toBeTruthy()
  } finally {
    await act(async () => root.unmount())
    host.remove()
    Object.assign(globalThis, original)
    open.mockRestore()
  }
})

test("disconnected featured providers show friendly everyday taglines instead of CLI tool names", async () => {
  const original = globalThis.fetch
  const host = document.createElement("div")
  document.body.append(host)
  const root = createRoot(host)
  globalThis.fetch = (async () =>
    Response.json({
      providers: { connected: [] },
      cliProviders: {
        available: true,
        items: [
          {
            id: "codex",
            label: "Codex",
            installed: true,
            loggedIn: false,
          },
        ],
      },
    })) as unknown as typeof fetch
  try {
    await act(async () =>
      root.render(<Providers language="en" onPick={() => {}} />),
    )
    expect(host.textContent).toContain("Use your ChatGPT subscription")
    expect(host.textContent).not.toContain("Via Codex")
  } finally {
    globalThis.fetch = original
    await act(async () => root.unmount())
    host.remove()
  }
})
