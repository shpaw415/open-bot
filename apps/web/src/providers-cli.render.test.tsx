import { afterAll, expect, spyOn, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { loginPrompt, ProviderLogin } from "./ProviderLogin"
import { accounts, Providers } from "./Providers"

const own = !GlobalRegistrator.isRegistered
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
if (own) GlobalRegistrator.register({ url: "http://localhost/" })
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
  const open = spyOn(Terminal.prototype, "open").mockImplementation(function (this: InstanceType<typeof Terminal>) {
    tty = this
  })
  const original = { WebSocket, fetch }
  const sent: string[] = []
  const requests: string[] = []
  let socket: Socket
  class Socket {
    readyState = 1
    onmessage!: (event: { data: Uint8Array }) => void
    constructor() { socket = this }
    send(data: Uint8Array) { sent.push(new TextDecoder().decode(data)) }
    close() {}
  }
  const host = document.createElement("div")
  const root = createRoot(host)
  const screen = (text: string) => act(async () => {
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
    await act(async () => root.render(
      <ProviderLogin id={crypto.randomUUID()} provider="openai" fr={false} onExit={() => {}} />,
    ))
    const field = () => host.querySelector<HTMLInputElement>('input[type="password"]')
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
