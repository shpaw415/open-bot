import { afterAll, expect, spyOn, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { PluginProviders } from "./PluginProviders"

const own = !GlobalRegistrator.isRegistered
if (own) GlobalRegistrator.register({ url: "http://localhost/" })
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
afterAll(async () => {
  if (own) await GlobalRegistrator.unregister()
})

test("discovery-only provider requires consent and a model before testing", async () => {
  const host = document.createElement("div")
  const root = createRoot(host)
  const provider = {
    id: "demo", plugin: "demo", name: "Demo", baseUrl: "https://example.org/v1",
    authorized: false, vault: null, enabled: true, locked: false,
    discovery: true, models: [] as string[],
  }
  const calls: string[] = []
  const fetchMock = spyOn(globalThis, "fetch").mockImplementation((async (_, init) => {
    if (init?.body) {
      const { action } = JSON.parse(String(init.body))
      calls.push(action)
      if (action === "authorize") provider.authorized = true
      if (action === "discover") provider.models = ["demo-chat"]
      if (action === "revoke") provider.authorized = false
    }
    return Response.json({ providers: [provider] })
  }) as typeof fetch)
  const button = (label: string) => Array.from(host.querySelectorAll("button"))
    .find(b => b.textContent?.includes(label))
  try {
    await act(async () => root.render(<PluginProviders fr={false} onChanged={() => {}} />))
    expect(host.textContent).toContain(provider.baseUrl)
    expect(host.textContent).toContain("Protocol: OpenAI-compatible")
    expect(host.textContent).not.toContain("16 output tokens")
    expect(button("Discover models")).toBeUndefined()
    await act(async () => button("Authorize destination")!.click())
    expect(button("Test connection")?.disabled).toBe(true)
    await act(async () => button("Discover models")!.click())
    await act(async () => button("Test connection")!.click())
    expect(host.textContent).toContain("Connection successful")
    await act(async () => button("Revoke access")!.click())
    expect(button("Test connection")).toBeUndefined()
    expect(calls).toEqual(["authorize", "discover", "test", "revoke"])
  } finally {
    fetchMock.mockRestore()
    await act(async () => root.unmount())
  }
})

test("pool requires an enabled, unlocked API-key grant and server support", async () => {
  const rootHost = document.createElement("div")
  const root = createRoot(rootHost)
  const providers = [{authorized:false}, {locked:true}, {enabled:false}, {vault:null}, {pool:undefined}, {}].map((override,i) => ({
    id:String(i), plugin:"demo", name:"Demo", baseUrl:"https://example.org", vault:"demo", models:[],
    authorized:true, enabled:true, locked:false, pool:{mode:"primary", keys:[{index:0,status:null,cooldownUntil:0}]}, ...override,
  }))
  const fetchMock = spyOn(globalThis,"fetch").mockResolvedValue(Response.json({providers}))
  try {
    await act(async () => root.render(<PluginProviders fr onChanged={() => {}} />))
    expect(Array.from(rootHost.children, c => !!c.querySelector("fieldset"))).toEqual([false,false,false,false,false,true])
    const pool = rootHost.querySelector("fieldset")!
    expect(pool.textContent).toContain("Ajouter une clé")
    expect(pool.textContent).toContain("avant le début du flux")
    expect(pool.textContent).toContain("supprime toutes les clés")
    expect(pool.querySelector("li button")).toBeNull()
  } finally {
    fetchMock.mockRestore()
    await act(async () => root.unmount())
  }
})

test("pool refreshes health, isolates key submissions and caps the pool at four", async () => {
  const host = document.createElement("div")
  const root = createRoot(host)
  const target = {id:"demo",baseUrl:"https://example.org/v1"}
  const until = Date.now() + 60000
  const pool = {mode:"failover", keys:[0,1,2].map(index => ({index,status:index ? 200 : 429,cooldownUntil:index ? 0 : until}))}
  const provider = {...target,plugin:"demo",name:"Demo",vault:"demo",models:[],enabled:true,locked:false,authorized:true,pool}
  const posts: unknown[] = []
  let changes = 0
  const fetchMock = spyOn(globalThis,"fetch").mockImplementation((async (_,init) => {
    if (init?.body) {
      const body = JSON.parse(String(init.body))
      posts.push(body)
      if (body.action === "poolMode") pool.mode = body.mode
      if (body.action === "addKey") pool.keys.push({index:3,status:200,cooldownUntil:0})
      if (body.action === "removeKey") pool.keys.splice(body.index,1)
      if (body.action === "revoke") provider.authorized = false
    }
    return Response.json({providers:[provider]})
  }) as typeof fetch)
  const button = (text:string) => Array.from(host.querySelectorAll("button")).find(b => b.textContent === text)!
  try {
    await act(async () => root.render(<PluginProviders fr={false} onChanged={() => { changes++ }} />))
    expect(host.querySelector("time")?.getAttribute("datetime")).toBe(new Date(until).toISOString())
    expect(host.querySelector("li")?.textContent).toContain("HTTP 429")
    expect(host.querySelectorAll('input[type="password"]')).toHaveLength(2)
    const extra = host.querySelector("fieldset input") as HTMLInputElement
    expect(button("Add key").disabled).toBe(true)
    await act(async () => {
      extra.value = "  extra-test-value  "
      extra.dispatchEvent(new Event("input",{bubbles:true}))
    })
    pool.keys[0] = {index:0,status:200,cooldownUntil:0}
    await act(async () => button("Refresh status").click())
    expect(host.querySelector("time")).toBeNull()
    expect(host.querySelector("li")?.textContent).toContain("HTTP 200")
    expect(changes).toBe(0)
    const mode = host.querySelector("select")!
    expect(mode.value).toBe("failover")
    await act(async () => {
      mode.value = "rotate"
      mode.dispatchEvent(new Event("change",{bubbles:true}))
    })
    await act(async () => button("Add key").click())
    expect(extra.value).toBe("")
    expect(host.innerHTML).not.toContain("extra-test-value")
    expect(host.querySelector("fieldset input")).toBeNull()
    expect(host.querySelectorAll("li button")).toHaveLength(3)
    await act(async () => button("Remove key 4").click())
    expect(button("Add key").disabled).toBe(true)
    await act(async () => button("Revoke access").click())
    expect(host.querySelector("fieldset")).toBeNull()
    expect(posts).toEqual([
      {...target,action:"poolMode",mode:"rotate"}, {...target,action:"addKey",key:"extra-test-value"},
      {...target,action:"removeKey",index:3}, {...target,action:"revoke"},
    ])
    for (const [url,init] of fetchMock.mock.calls) {
      expect(url).toBe("/api/providers/plugins")
      if (init?.body) {
        expect(init.method).toBe("POST")
        expect(new Headers(init.headers).get("X-Open-Bot-Provider")).toBe("1")
      }
    }
  } finally {
    fetchMock.mockRestore()
    await act(async () => root.unmount())
  }
})

test("each destination shows its protocol and test cost before consent in both languages", async () => {
  const host = document.createElement("div")
  const root = createRoot(host)
  const providers = ["openai-compatible", "anthropic-messages", "openai-responses"].map((protocol, i) => ({
    id: `demo-${i}`, plugin: "demo", name: "Demo", baseUrl: `https://example.org/${i}`, protocol,
    authorized: false, vault: null, enabled: true, locked: false, discovery: false, models: ["demo-chat"],
  }))
  const fetchMock = spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ providers }))
  try {
    for (const fr of [false, true]) {
      await act(async () => root.render(<PluginProviders fr={fr} onChanged={() => {}} />))
      const labels = [fr ? "Compatible avec OpenAI" : "OpenAI-compatible", "Anthropic Messages", "OpenAI Responses"]
      expect(host.children.length).toBe(providers.length)
      Array.from(host.children).forEach((card, i) => {
        expect(card.textContent).toContain(providers[i]!.baseUrl)
        expect(card.textContent).toContain(`${fr ? "Protocole :" : "Protocol:"} ${labels[i]}`)
        expect(card.textContent).toContain(fr ? "peut être facturé" : "may incur charges")
        expect(card.textContent?.includes(fr ? "jusqu’à 16 jetons de sortie" : "up to 16 output tokens")).toBe(providers[i]!.protocol === "openai-responses")
        expect(card.querySelector("button")?.textContent).toContain(fr ? "Autoriser cette adresse" : "Authorize destination")
      })
    }
  } finally {
    fetchMock.mockRestore()
    await act(async () => root.unmount())
  }
})
