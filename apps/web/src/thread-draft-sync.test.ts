import { describe, expect, test } from "bun:test"
import { writeBlankDraft } from "./draft"
import {
  isThreadDraftMeaningful,
  mergeDraftConflict,
  readLastChatTarget,
  ThreadDraftSyncClient,
  threadDraftTitle,
  writeLastChatTarget,
} from "./thread-draft-sync"

function memoryStorage() {
  const map = new Map<string, string>()
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value)
    },
    removeItem: (key: string) => {
      map.delete(key)
    },
    dump: () => map,
  }
}

function createHarness(opts?: { open?: boolean; userId?: string }) {
  const storage = memoryStorage()
  let open = opts?.open ?? true
  const sent: { type: string; properties: Record<string, unknown> }[] = []
  const keepalives: { url: string; body: string }[] = []
  let handlers: {
    onOpen?: () => void
    onClose?: () => void
    onDraftEvent?: (event: {
      type: string
      properties: Record<string, unknown>
    }) => void
  } = {}
  let clock = 1_700_000_000_000

  const client = new ThreadDraftSyncClient(opts?.userId ?? "u1", {
    storage,
    debounceMs: 10,
    now: () => ++clock,
    isSocketOpen: () => open,
    sendSocket: (frame) => {
      if (!open) return false
      sent.push(frame)
      return true
    },
    subscribeSocket: (h) => {
      handlers = h
      if (open) h.onOpen?.()
      return () => {
        handlers = {}
      }
    },
    fetchKeepalive: (url, body) => {
      keepalives.push({ url, body })
    },
  })
  return {
    client,
    storage,
    sent,
    keepalives,
    setOpen(next: boolean) {
      open = next
      if (next) handlers.onOpen?.()
      else handlers.onClose?.()
    },
    receive(type: string, properties: Record<string, unknown>) {
      handlers.onDraftEvent?.({ type, properties })
    },
  }
}

describe("thread-draft-sync helpers", () => {
  test("isThreadDraftMeaningful detects persona-only, option-only, and text drafts", () => {
    const empty = {
      text: "   ",
      personaId: "assistant",
      dirId: "",
      projectId: "",
      unlimitedSteps: false,
      sandboxProfile: "",
      modelKey: "",
      effort: "",
    }
    expect(isThreadDraftMeaningful(empty)).toBe(false)
    expect(isThreadDraftMeaningful({ ...empty, personaId: "coder" })).toBe(true)
    expect(isThreadDraftMeaningful({ ...empty, dirId: "dir-1" })).toBe(true)
    expect(isThreadDraftMeaningful({ ...empty, unlimitedSteps: true })).toBe(
      true,
    )
    expect(isThreadDraftMeaningful({ ...empty, text: "hi" })).toBe(true)
  })

  test("mergeDraftConflict preserves disjoint edits across devices", () => {
    const base = {
      text: "Hello",
      personaId: "assistant",
      dirId: "",
      projectId: "",
      unlimitedSteps: false,
      sandboxProfile: "",
      modelKey: "",
      effort: "",
    }
    const merged = mergeDraftConflict(
      base,
      { ...base, text: "Hello world" },
      { ...base, personaId: "coder", dirId: "dir-9" },
    )
    expect(merged.text).toBe("Hello world")
    expect(merged.personaId).toBe("coder")
    expect(merged.dirId).toBe("dir-9")
  })

  test("readLastChatTarget / writeLastChatTarget handles threads and drafts cleanly", () => {
    const store = memoryStorage()
    expect(readLastChatTarget(store)).toBeNull()
    writeLastChatTarget({ kind: "draft", id: "d_abc1234567" }, store)
    expect(readLastChatTarget(store)).toEqual({
      kind: "draft",
      id: "d_abc1234567",
    })
    writeLastChatTarget({ kind: "thread", id: "ses_123" }, store)
    expect(readLastChatTarget(store)).toEqual({
      kind: "thread",
      id: "ses_123",
    })
    writeLastChatTarget(null, store)
    expect(readLastChatTarget(store)).toBeNull()
  })

  test("threadDraftTitle picks the first non-empty line and truncates cleanly", () => {
    expect(threadDraftTitle({ text: "\n  First line  \nSecond" })).toBe(
      "First line",
    )
    expect(threadDraftTitle({ text: "   " })).toBe("")
  })
})

describe("ThreadDraftSyncClient (WebSocket live sync)", () => {
  test("pushes immediate option changes over WS, coalesces in-flight edits, and ignores own echo", () => {
    const h = createHarness()
    h.client.start()
    expect(h.sent[0]?.type).toBe("drafts.sync")
    h.receive("drafts.synced", {
      tabId: "tab_self",
      results: [],
      drafts: [],
      deleted: [],
      serverNow: 1000,
    })

    h.client.upsertLocal(
      "d_live12345",
      { personaId: "coder" },
      { immediate: true },
    )
    expect(h.sent[1]?.type).toBe("drafts.upsert")
    const req1 = String(h.sent[1]?.properties.requestId)

    // Edit text while first upsert is still in flight
    h.client.upsertLocal("d_live12345", { text: "Draft v2" }, { immediate: true })
    // Coalesced — still waiting for first ack before sending second
    expect(h.sent).toHaveLength(2)

    // Ack first upsert → automatically flushes the queued second edit with baseVersion 1
    h.receive("drafts.ack", {
      requestId: req1,
      id: "d_live12345",
      tabId: "tab_self",
      draft: {
        id: "d_live12345",
        text: "",
        personaId: "coder",
        dirId: "",
        projectId: "",
        unlimitedSteps: false,
        sandboxProfile: "",
        modelKey: "",
        effort: "",
        version: 1,
        createdAt: 1001,
        updatedAt: 1001,
      },
    })
    expect(h.sent).toHaveLength(3)
    expect(h.sent[2]?.type).toBe("drafts.upsert")
    expect(h.sent[2]?.properties.baseVersion).toBe(1)
    expect((h.sent[2]?.properties.draft as { text: string }).text).toBe(
      "Draft v2",
    )

    // Echo from our own tabId is ignored
    h.receive("drafts.updated", {
      originTabId: "tab_self",
      draft: {
        id: "d_live12345",
        text: "Old echo",
        personaId: "assistant",
        version: 1,
        createdAt: 1001,
        updatedAt: 1001,
      },
    })
    expect(h.client.get("d_live12345")?.text).toBe("Draft v2")
  })

  test("applies remote WS drafts.updated and drafts.deleted live, and merges conflicts", () => {
    const h = createHarness()
    h.client.start()
    h.receive("drafts.synced", {
      tabId: "tab_a",
      results: [],
      drafts: [],
      deleted: [],
      serverNow: 2000,
    })

    // Remote device creates a draft → appears locally immediately without HTTP fetch
    h.receive("drafts.updated", {
      originTabId: "tab_b",
      draft: {
        id: "d_remote123",
        text: "From phone",
        personaId: "analyst",
        dirId: "",
        projectId: "",
        unlimitedSteps: false,
        sandboxProfile: "",
        modelKey: "",
        effort: "",
        version: 1,
        createdAt: 2010,
        updatedAt: 2010,
      },
    })
    expect(h.client.get("d_remote123")?.personaId).toBe("analyst")
    expect(h.client.get("d_remote123")?.text).toBe("From phone")

    // Local edits text while remote changes persona → conflict merges both fields!
    h.client.upsertLocal(
      "d_remote123",
      { text: "From phone + desktop" },
      { immediate: true },
    )
    const reqId = String(h.sent.at(-1)?.properties.requestId)
    h.receive("drafts.conflict", {
      requestId: reqId,
      id: "d_remote123",
      draft: {
        id: "d_remote123",
        text: "From phone",
        personaId: "coder",
        dirId: "dir-work",
        projectId: "",
        unlimitedSteps: false,
        sandboxProfile: "",
        modelKey: "",
        effort: "",
        version: 2,
        createdAt: 2010,
        updatedAt: 2020,
      },
    })
    const merged = h.client.get("d_remote123")
    expect(merged?.text).toBe("From phone + desktop")
    expect(merged?.personaId).toBe("coder")
    expect(merged?.dirId).toBe("dir-work")
    // Re-pushed automatically against server version 2
    expect(h.sent.at(-1)?.properties.baseVersion).toBe(2)

    // Remote delete removes draft locally
    h.receive("drafts.deleted", {
      originTabId: "tab_b",
      id: "d_remote123",
      version: 4,
      deletedAt: 2050,
    })
    expect(h.client.get("d_remote123")).toBeNull()
  })

  test("queues offline edits, replays via drafts.sync on reconnect, and flushes via keepalive on pagehide", () => {
    const h = createHarness({ open: false })
    h.client.start()
    h.client.upsertLocal(
      "d_offline99",
      { personaId: "coder", text: "Offline note" },
      { immediate: true },
    )
    expect(h.sent).toHaveLength(0)
    expect(h.client.isPendingSync("d_offline99")).toBe(true)

    // Pagehide flushes via keepalive HTTP fallback
    h.client.flushKeepalive()
    expect(h.keepalives).toHaveLength(1)
    expect(h.keepalives[0]?.url).toBe("/api/thread-drafts/sync")

    // WS reconnects → replays queued mutation in drafts.sync
    h.setOpen(true)
    expect(h.sent[0]?.type).toBe("drafts.sync")
    const mutations = h.sent[0]?.properties.mutations as { id: string }[]
    expect(mutations.map((m) => m.id)).toContain("d_offline99")
  })

  test("migrates legacy ob-draft:blank:<userId> text into a dirty draft", () => {
    const storage = memoryStorage()
    writeBlankDraft(storage, "u-legacy", "Old blank text")
    const client = new ThreadDraftSyncClient("u-legacy", {
      storage,
      isSocketOpen: () => false,
      sendSocket: () => false,
      subscribeSocket: () => () => {},
    })
    const list = client.list()
    expect(list).toHaveLength(1)
    expect(list[0]?.text).toBe("Old blank text")
    expect(storage.getItem("ob-draft:blank:u-legacy")).toBeNull()
  })

  test("consumedIds blocks late drafts.ack resurrection and clearLocalForLogout wipes cache", () => {
    const h = createHarness()
    h.client.start()
    h.receive("drafts.hello", { tabId: "tab_1" })
    h.client.upsertLocal("d_sent12345", { text: "Sending now" }, { immediate: true })
    const reqId = String(h.sent.at(-1)?.properties.requestId)
    h.client.markConsumed("d_sent12345")

    // Late ack arrives after markConsumed -> MUST NOT resurrect!
    h.receive("drafts.ack", {
      requestId: reqId,
      id: "d_sent12345",
      tabId: "tab_1",
      draft: {
        id: "d_sent12345",
        text: "Sending now",
        personaId: "assistant",
        version: 1,
        createdAt: 100,
        updatedAt: 100,
      },
    })
    expect(h.client.get("d_sent12345")).toBeNull()

    // Logout clears localStorage cache & flushes pending dirty edits via keepalive
    h.client.upsertLocal("d_logout123", { text: "Keep before logout" }, { immediate: true })
    h.client.clearLocalForLogout()
    expect(h.client.list()).toHaveLength(0)
    expect(h.storage.getItem("ob-thread-drafts:v2:u1")).toBeNull()
    expect(h.keepalives.length).toBeGreaterThanOrEqual(1)
    expect(JSON.parse(h.keepalives.at(-1)!.body).noSnapshot).toBe(true)
  })

  test("chunks large offline backlogs under WS and keepalive byte limits without bricking sync", () => {
    const h = createHarness({ open: false })
    h.client.start()
    const big = "x".repeat(50_000)
    for (let i = 1; i <= 5; i++) {
      h.client.upsertLocal(`d_big000000${i}`, { text: big }, { immediate: true })
    }
    // Keepalive packs under 56 KB cap (at most 1 of the 50 KB drafts fits)
    h.client.setActiveDraftId("d_big0000003")
    h.client.flushKeepalive()
    expect(h.keepalives).toHaveLength(1)
    expect(h.keepalives[0]!.body.length).toBeLessThan(60_000)
    const kaParsed = JSON.parse(h.keepalives[0]!.body) as {
      mutations: { id: string }[]
    }
    expect(kaParsed.mutations[0]?.id).toBe("d_big0000003")

    // Reconnect chunks drafts.sync under 160 KB (3 drafts fit, 2 drain after synced)
    h.setOpen(true)
    expect(h.sent[0]?.type).toBe("drafts.sync")
    const syncFrameBytes = JSON.stringify(h.sent[0]).length
    expect(syncFrameBytes).toBeLessThan(180_000)
    const sentInBatch = (
      h.sent[0]?.properties.mutations as { id: string }[]
    ).map((m) => m.id)
    expect(sentInBatch.length).toBeLessThan(5)
    expect(sentInBatch).toContain("d_big0000003")
  })

  test("R1/R2/R3: backspace to empty before sync reuses ID; drafts.reset wipes dirty unsynced drafts; clearing 64 KB error emits error clear", () => {
    // Before server sync: type -> backspace to empty -> type again works on same ID
    const h = createHarness({ open: false })
    h.client.start()
    h.client.upsertLocal("d_retype123", { text: "a" })
    expect(h.client.get("d_retype123")?.text).toBe("a")
    h.client.upsertLocal("d_retype123", { text: "" })
    expect(h.client.get("d_retype123")).toBeNull()
    expect(h.client.isConsumed("d_retype123")).toBe(false)
    h.client.upsertLocal("d_retype123", { text: "Second try" })
    expect(h.client.get("d_retype123")?.text).toBe("Second try")

    // R3: 64 KB error clears and emits local-meta even when line 1 title is unchanged
    const emittedKinds: string[] = []
    h.client.subscribe((change) => emittedKinds.push(change.kind))
    h.client.upsertLocal("d_retype123", {
      text: `Title\n${"x".repeat(66_000)}`,
    })
    expect(h.client.getLastError()).toContain("64 Ko")
    emittedKinds.length = 0
    h.client.upsertLocal("d_retype123", { text: "Title\nshort" })
    expect(h.client.getLastError()).toBe("")
    expect(emittedKinds).toContain("local-meta")

    // R2: drafts.reset wipes dirty unsynced drafts and does not re-upload them
    h.setOpen(true)
    h.sent.length = 0
    h.client.upsertLocal("d_pre_reset", { text: "Unsynced dirty" })
    h.receive("drafts.reset", { serverNow: 9999 })
    expect(h.client.list()).toHaveLength(0)
    const syncFrame = h.sent.find((f) => f.type === "drafts.sync")
    expect(syncFrame?.properties.mutations).toBeUndefined()
  })
})
