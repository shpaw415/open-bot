import { expect, test } from "bun:test"
import { openDatabase } from "@open-bot/db"
import { applyThreadModelChoice, applyModelChoice, threadModelChoice } from "./effort"
import type { EventHub } from "./events"
import { bindInferenceHub, restartForInference } from "./inference-restart"
import { reconcileSelections } from "./inference-selection"

const id = "obp-plugin-chat-0123456789abcdef01234567"
const catalog = { [id]: { models: { keep: {} } } }
function fixture() {
  const db = openDatabase(":memory:")
  db.createUser({ id: "a", email: "a@localhost", role: "user", passwordHash: "hash",
    createdAt: 1, disabled: false, mustChangePassword: false })
  db.ensureDesktop({ userId: "a", selectedProvider: id, selectedModel: "gone", thinkingEffort: "high",
    lastActiveAt: 1, llmToken: "fixture", opencodePassword: "fixture", vikingKey: "fixture" })
  for (const modelId of ["gone", "keep"]) db.setThreadModel({ userId: "a", sessionId: modelId,
    providerId: id, modelId, effort: "high", agent: "build-unlimited" })
  return db
}

test("removed model clears default without waking; pin blocks fallback until saved replacement", async () => {
  const db = fixture()
  reconcileSelections(db, "a", catalog)
  expect(db.desktop("a")).toMatchObject({ selectedProvider: null, selectedModel: null, thinkingEffort: null, lastActiveAt: 1 })
  expect(db.threadModel("a", "keep")).toMatchObject({providerId: id, modelId: "keep", effort: "high"})
  const row = db.threadModel("a", "gone")
  expect(row).toMatchObject({effort: null, agent: "build-unlimited"})
  const model = { providerID: "other", modelID: "fallback" }
  await expect(applyThreadModelChoice(db, "a", "gone", {model})).rejects.toThrow("Select and save")
  await expect(applyModelChoice(db, "a", {}, threadModelChoice(row))).rejects.toThrow("Select and save")
  db.setThreadModel({userId:"a", sessionId:"gone", providerId:"other", modelId:"fallback", effort:null})
  const body = {}
  await applyThreadModelChoice(db, "a", "gone", body)
  expect(body).toMatchObject({model, agent:"build-unlimited"})
})

test("provider removal or new destination invalidates all old pins, never reactivating implicitly", async () => {
  const replacements: Record<string, { models: object }>[] = [{}, { [`${id}2`]: catalog[id] }]
  for (const next of replacements) {
    const db = fixture()
    reconcileSelections(db, "a", next)
    reconcileSelections(db, "a", catalog)
    expect(db.desktop("a")?.selectedProvider).toBeNull()
    for (const session of ["gone", "keep"])
      await expect(applyThreadModelChoice(db, "a", session, {})).rejects.toThrow("Select and save")
  }
})

test("background lifecycle waits for deferred restart and exact served catalog, including last removal", async () => {
  for (const remove of [false, true]) {
    const db = fixture()
    const events: unknown[] = []
    const hub = {emit: (_: string, event: unknown) => events.push(event)} as unknown as EventHub
    bindInferenceHub(db, hub)
    const drain = Promise.withResolvers<void>()
    const all = [{ id, models: catalog[id].models }]
    const replies = [null, {}, {connected:[id],all:[{id, models:{keep:{},gone:{}}}]},
      {connected:[], all}, remove ? {connected:[],all:[]} : {connected:[id],all}]
    await restartForInference(db,"a",remove ? {} : catalog, undefined, {
      restart: async (_, opts) => { expect(opts?.hub).toBe(hub) },
      pending: () => drain.promise,
      sleep: async () => {}, read: async () => replies.shift(),
    })
    expect(events).toHaveLength(0)
    expect(replies).toHaveLength(5)
    drain.resolve()
    await Bun.sleep(0)
    expect(events).toEqual([{type:"models.changed"}])
    expect(replies).toHaveLength(0)
  }
})

test("persistent mismatch stops polling without announcing success", async () => {
  let reads = 0
  let emitted = false
  const hub = {emit: () => { emitted = true }} as unknown as EventHub
  await restartForInference(fixture(), "a", catalog, hub, {
    restart: async () => {}, pending: () => undefined, sleep: async () => {},
    read: async () => { reads++; return {connected:[], all:[]} },
  })
  await Bun.sleep(0)
  expect(reads).toBe(30)
  expect(emitted).toBe(false)
})
