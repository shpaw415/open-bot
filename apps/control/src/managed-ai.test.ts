import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import type { Db } from "@open-bot/db"
import { managedSettings, managedKey, managedModels } from "./managed-ai"

test("claim uses JSON and keeps the issued credential private through a catalog outage", async () => {
  const settings = new Map<string, string>()
  const db = {
    getSetting: (k: string) => settings.get(k) ?? null,
    setSetting: (k: string, v: string) => settings.set(k, v),
  } as unknown as Db
  const user = { id: "pair-test", role: "admin" }
  const send = (method: string, action: string) => managedSettings(new Request("https://test/api/managed-ai", {
    method, body: JSON.stringify({ team: false, action }),
  }), db, user)
  const { url, code } = await (await send("POST", "pair")).json()
  const stale = await managedSettings(new Request("https://test/api/managed-ai", {
    method: "PUT", body: JSON.stringify({team:false,action:"claim",code:"stale"}),
  }),db,user)
  expect(await stale.json()).toEqual({error:"expired"})
  const key = `obai_${"x".repeat(43)}`
  const original = globalThis.fetch
  try {
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init)
      if (req.url.endsWith("/v1/capabilities")) return new Response(null, {status:503})
      expect(req.url).toBe("https://ai.m2-tech.cloud/pair/claim")
      expect(req.headers.get("content-type")).toBe("application/json")
      const {proof} = await req.json()
      expect(url).toBe(`https://ai.m2-tech.cloud/#pair=${code}.${createHash("sha256").update(proof).digest("base64url")}`)
      return Response.json({key})
    }) as typeof fetch
    const response = await send("PUT", "claim")
    expect(await response.json()).toEqual({team:false, editable:true, connected:true, suite:false, unavailable:true, origin:"https://ai.m2-tech.cloud"})
    expect(managedKey(db,user.id)).toBe(key)
  } finally {
    globalThis.fetch = original
  }
})

test("managed provider is opt-in and team mode isolates the member's personal credential", async () => {
  const settings = new Map<string, string>()
  const db = {
    getSetting: (k: string) => settings.get(k) ?? null,
    setSetting: (k: string, v: string) => settings.set(k, v),
  } as unknown as Db
  const user = { id: "member", role: "user" }
  expect(await managedModels(db, user.id)).toEqual([])
  settings.set("managed_ai:member", "personal-fixture")
  settings.set("team_config", JSON.stringify({ mode: "team" }))
  expect(managedKey(db, user.id)).toBeNull()
  settings.set("managed_ai_team", "shared-fixture")
  const req = new Request("https://test/api/managed-ai")
  const status = await managedSettings(req, db, user)
  expect(await status.json()).toEqual({ team: true, connected: true, suite: false, editable: false, origin: "https://ai.m2-tech.cloud" })
  const remove = () => new Request(req, { method: "DELETE", body: JSON.stringify({ team: true }) })
  expect((await managedSettings(remove(), db, user)).status).toBe(403)
  expect(managedKey(db, user.id)).toBe("shared-fixture")
  expect((await managedSettings(remove(), db, { id: "owner", role: "admin" })).status).toBe(200)
  expect(managedKey(db, user.id)).toBeNull()
  settings.delete("team_config")
  expect(managedKey(db, user.id)).toBe("personal-fixture")
})
