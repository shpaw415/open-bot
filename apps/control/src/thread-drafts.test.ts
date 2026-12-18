import { describe, expect, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openDatabase } from "@open-bot/db"
import type { EventHub, EventsSocketData, HubEvent, HubSocket } from "./events"
import {
  broadcastDraftsReset,
  broadcastUpdatedDraftsSince,
  consumeThreadDraft,
  handleThreadDraftFrame,
  handleThreadDraftsHttp,
  sendDraftsHello,
} from "./thread-drafts"
import { ThreadDraftSyncClient } from "../../web/src/thread-draft-sync"

function setup() {
  const db = openDatabase(
    join(mkdtempSync(join(tmpdir(), "ob-drafts-")), "bot.sqlite"),
  )
  const user = {
    id: "u1",
    email: "u1@localhost",
    passwordHash: "hash",
    role: "user" as const,
    createdAt: 1,
    mustChangePassword: false,
    disabled: false,
  }
  db.createUser(user)
  db.createSession({
    id: "sess-1",
    userId: user.id,
    tokenHash: "tok-hash-1",
    expiresAt: Date.now() + 60_000,
  })

  const emitted: { userId: string; event: HubEvent }[] = []
  const hub = {
    emit(userId: string, event: HubEvent) {
      emitted.push({ userId, event })
    },
  } as unknown as EventHub

  const sent: { type: string; properties: Record<string, unknown> }[] = []
  let closed: { code?: number; reason?: string } | null = null
  const ws: HubSocket = {
    send(raw: string) {
      sent.push(JSON.parse(raw))
    },
    close(code?: number, reason?: string) {
      closed = { code, reason }
    },
  }
  const data: EventsSocketData = {
    kind: "events",
    userId: user.id,
    tabId: "tab_a",
    sessionTokenHash: "tok-hash-1",
    sessionExpiresAt: Date.now() + 60_000,
  }
  return {
    db,
    user,
    hub,
    emitted,
    ws,
    data,
    sent,
    getClosed: () => closed,
  }
}

describe("handleThreadDraftFrame (WebSocket live sync)", () => {
  test("passes non-draft frames through untouched", () => {
    const { db, hub, ws, data, sent } = setup()
    expect(
      handleThreadDraftFrame(
        ws,
        data,
        JSON.stringify({ type: "ui.ready", properties: {} }),
        db,
        hub,
      ),
    ).toBe(false)
    expect(sent).toHaveLength(0)
  })

  test("upserts, acks, broadcasts with originTabId, detects conflicts, and auto-deletes empty drafts", () => {
    const { db, hub, ws, data, sent, emitted } = setup()

    // Create draft with persona + text
    expect(
      handleThreadDraftFrame(
        ws,
        data,
        JSON.stringify({
          type: "drafts.upsert",
          properties: {
            requestId: "r1",
            draft: {
              id: "d_abc1234567",
              text: "Drafting prompt",
              personaId: "coder",
              dirId: "dir-1",
              projectId: "local:p1",
              unlimitedSteps: true,
              sandboxProfile: "",
              modelKey: "openai/gpt-5",
              effort: "high",
            },
          },
        }),
        db,
        hub,
      ),
    ).toBe(true)

    expect(sent).toHaveLength(1)
    expect(sent[0]?.type).toBe("drafts.ack")
    expect(sent[0]?.properties.tabId).toBe("tab_a")
    expect((sent[0]?.properties.draft as { version: number }).version).toBe(1)

    expect(emitted).toHaveLength(1)
    expect(emitted[0]?.event.type).toBe("drafts.updated")
    expect(
      (emitted[0]?.event.properties as { originTabId?: string }).originTabId,
    ).toBe("tab_a")

    // Stale baseVersion triggers drafts.conflict
    handleThreadDraftFrame(
      ws,
      data,
      JSON.stringify({
        type: "drafts.upsert",
        properties: {
          requestId: "r2",
          baseVersion: 0,
          draft: {
            id: "d_abc1234567",
            text: "Stale write",
            personaId: "assistant",
          },
        },
      }),
      db,
      hub,
    )
    expect(sent[1]?.type).toBe("drafts.conflict")
    expect((sent[1]?.properties.draft as { text: string }).text).toBe(
      "Drafting prompt",
    )

    // Clearing text with a STALE baseVersion returns conflict instead of deleting remote edits
    handleThreadDraftFrame(
      ws,
      data,
      JSON.stringify({
        type: "drafts.upsert",
        properties: {
          requestId: "r-stale-clear",
          baseVersion: 0,
          draft: {
            id: "d_abc1234567",
            text: "   ",
            personaId: "assistant",
            dirId: "",
            projectId: "",
            unlimitedSteps: false,
            sandboxProfile: "",
            modelKey: "",
            effort: "",
          },
        },
      }),
      db,
      hub,
    )
    expect(sent[2]?.type).toBe("drafts.conflict")
    expect(db.threadDraftById("u1", "d_abc1234567")?.text).toBe("Drafting prompt")

    // Clearing text with matching baseVersion auto-deletes and broadcasts drafts.deleted
    handleThreadDraftFrame(
      ws,
      data,
      JSON.stringify({
        type: "drafts.upsert",
        properties: {
          requestId: "r3",
          baseVersion: 1,
          draft: {
            id: "d_abc1234567",
            text: "   ",
            personaId: "assistant",
            dirId: "",
            projectId: "",
            unlimitedSteps: false,
            sandboxProfile: "",
            modelKey: "",
            effort: "",
          },
        },
      }),
      db,
      hub,
    )
    expect(sent[3]?.type).toBe("drafts.ack")
    expect(sent[3]?.properties.deleted).toBe(true)
    expect(emitted.at(-1)?.event.type).toBe("drafts.deleted")
  })

  test("handles drafts.sync batching and delta pulls with tombstones", () => {
    const { db, hub, ws, data, sent } = setup()
    handleThreadDraftFrame(
      ws,
      data,
      JSON.stringify({
        type: "drafts.sync",
        properties: {
          requestId: "sync-1",
          mutations: [
            {
              kind: "upsert",
              draft: {
                id: "d_offline111",
                text: "Typed offline",
                personaId: "researcher",
              },
            },
          ],
        },
      }),
      db,
      hub,
    )
    expect(sent[0]?.type).toBe("drafts.synced")
    const props = sent[0]?.properties as {
      drafts: { id: string; personaId: string }[]
      serverNow: number
    }
    expect(props.drafts).toHaveLength(1)
    expect(props.drafts[0]?.personaId).toBe("researcher")

    // Delete via WS and pull delta since previous cursor
    handleThreadDraftFrame(
      ws,
      data,
      JSON.stringify({
        type: "drafts.delete",
        properties: { requestId: "del-1", id: "d_offline111" },
      }),
      db,
      hub,
    )
    handleThreadDraftFrame(
      ws,
      data,
      JSON.stringify({
        type: "drafts.sync",
        properties: { requestId: "sync-2", since: props.serverNow - 1 },
      }),
      db,
      hub,
    )
    const synced2 = sent[2]?.properties as {
      drafts: unknown[]
      deleted: { id: string }[]
    }
    expect(synced2.drafts).toHaveLength(0)
    expect(synced2.deleted.map((d) => d.id)).toContain("d_offline111")
  })

  test("rejects revoked sessions and closes the socket", () => {
    const { db, hub, ws, data, sent, getClosed } = setup()
    db.deleteSession("sess-1")
    expect(
      handleThreadDraftFrame(
        ws,
        data,
        JSON.stringify({
          type: "drafts.sync",
          properties: { requestId: "r-revoked" },
        }),
        db,
        hub,
      ),
    ).toBe(true)
    expect(sent).toHaveLength(0)
    expect(getClosed()?.reason).toBe("session_revoked")
  })

  test("consumeThreadDraft and broadcastUpdatedDraftsSince emit WS updates", () => {
    const { db, user, hub, emitted } = setup()
    const before = Date.now() - 1
    db.upsertThreadDraft(user.id, {
      id: "d_consume123",
      text: "Send me",
      personaId: "coder",
      dirId: null,
      projectId: null,
      unlimitedSteps: false,
      sandboxProfile: null,
      modelKey: null,
      effort: null,
    })
    broadcastUpdatedDraftsSince(db, user.id, hub, before)
    expect(emitted.at(-1)?.event.type).toBe("drafts.updated")

    consumeThreadDraft(db, user.id, "d_consume123", hub)
    expect(db.threadDraftById(user.id, "d_consume123")).toBeNull()
    expect(emitted.at(-1)?.event.type).toBe("drafts.deleted")
  })
})

describe("handleThreadDraftsHttp (pagehide keepalive fallback)", () => {
  test("enforces same-origin CSRF and applies keepalive batch sync", async () => {
    const { db, user, hub, emitted } = setup()
    const url = new URL("https://bot.example/api/thread-drafts/sync")

    const badReq = new Request(url, {
      method: "POST",
      headers: {
        origin: "https://evil.example",
        "content-type": "application/json",
      },
      body: JSON.stringify({ mutations: [] }),
    })
    const badRes = await handleThreadDraftsHttp(
      badReq,
      url,
      db,
      user,
      hub,
      "https://bot.example",
    )
    expect(badRes?.status).toBe(403)

    const goodReq = new Request(url, {
      method: "POST",
      headers: {
        origin: "https://bot.example",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        originTabId: "tab_close",
        mutations: [
          {
            kind: "upsert",
            draft: {
              id: "d_keepalive1",
              text: "Saved on tab close",
              personaId: "writer",
            },
          },
        ],
      }),
    })
    const goodRes = await handleThreadDraftsHttp(
      goodReq,
      url,
      db,
      user,
      hub,
      "https://bot.example",
    )
    expect(goodRes?.status).toBe(200)
    const body = (await goodRes?.json()) as {
      drafts: { id: string; personaId: string }[]
    }
    expect(body.drafts[0]?.personaId).toBe("writer")
    expect(emitted.at(-1)?.event.type).toBe("drafts.updated")

    // noSnapshot: true skips returning snapshot payload on pagehide keepalive
    const keepaliveReq = new Request(url, {
      method: "POST",
      headers: {
        origin: "https://bot.example",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        noSnapshot: true,
        mutations: [
          {
            kind: "upsert",
            draft: {
              id: "d_keepalive2",
              text: "Fast tab close",
              personaId: "coder",
            },
          },
        ],
      }),
    })
    const keepaliveRes = await handleThreadDraftsHttp(
      keepaliveReq,
      url,
      db,
      user,
      hub,
      "https://bot.example",
    )
    expect(keepaliveRes?.status).toBe(200)
    const keepaliveBody = (await keepaliveRes?.json()) as Record<string, unknown>
    expect(keepaliveBody.ok).toBe(true)
    expect("drafts" in keepaliveBody).toBe(false)
  })
})

describe("end-to-end client <-> server WebSocket sync against real SQLite", () => {
  test("two clients stay live-synced, resolve disjoint conflicts, block send-race resurrection, and honor desktop reset", () => {
    const db = openDatabase(
      join(mkdtempSync(join(tmpdir(), "ob-e2e-")), "bot.sqlite"),
    )
    const user = {
      id: "u-e2e",
      email: "e2e@localhost",
      passwordHash: "hash",
      role: "user" as const,
      createdAt: 1,
      mustChangePassword: false,
      disabled: false,
    }
    db.createUser(user)
    db.createSession({
      id: "sess-e2e",
      userId: user.id,
      tokenHash: "tok-e2e",
      expiresAt: Date.now() + 60_000,
    })

    const peerHandlers = new Map<
      string,
      {
        onOpen?: () => void
        onClose?: () => void
        onDraftEvent?: (ev: {
          type: string
          properties: Record<string, unknown>
        }) => void
      }
    >()
    const peerOpen = new Map<string, boolean>()
    const hub = {
      emit(_userId: string, event: HubEvent) {
        for (const [id, h] of peerHandlers.entries()) {
          if (!peerOpen.get(id)) continue
          h.onDraftEvent?.({
            type: event.type,
            properties: (event.properties ?? {}) as Record<string, unknown>,
          })
        }
      },
    } as unknown as EventHub

    const makePeer = (tabId: string) => {
      const store = new Map<string, string>()
      peerOpen.set(tabId, true)
      const ws: HubSocket = {
        send(raw: string) {
          if (!peerOpen.get(tabId)) return
          const parsed = JSON.parse(raw) as {
            type: string
            properties?: Record<string, unknown>
          }
          peerHandlers.get(tabId)?.onDraftEvent?.({
            type: parsed.type,
            properties: parsed.properties ?? {},
          })
        },
      }
      const data: EventsSocketData = {
        kind: "events",
        userId: user.id,
        tabId,
        sessionTokenHash: "tok-e2e",
        sessionExpiresAt: Date.now() + 60_000,
      }
      const remoteDeleted: string[] = []
      const client = new ThreadDraftSyncClient(user.id, {
        storage: {
          getItem: (k) => store.get(k) ?? null,
          setItem: (k, v) => {
            store.set(k, v)
          },
          removeItem: (k) => {
            store.delete(k)
          },
        },
        debounceMs: 0,
        isSocketOpen: () => Boolean(peerOpen.get(tabId)),
        sendSocket: (frame) => {
          if (!peerOpen.get(tabId)) return false
          handleThreadDraftFrame(ws, data, JSON.stringify(frame), db, hub)
          return true
        },
        subscribeSocket: (h) => {
          peerHandlers.set(tabId, h)
          if (peerOpen.get(tabId)) {
            sendDraftsHello(ws, data)
            h.onOpen?.()
          }
          return () => {
            peerHandlers.delete(tabId)
          }
        },
        fetchKeepalive: () => {},
      })
      client.subscribeRemoteDelete((id) => remoteDeleted.push(id))
      client.start()
      return {
        client,
        remoteDeleted,
        setOpen(next: boolean) {
          peerOpen.set(tabId, next)
          if (next) {
            sendDraftsHello(ws, data)
            peerHandlers.get(tabId)?.onOpen?.()
          } else {
            peerHandlers.get(tabId)?.onClose?.()
          }
        },
      }
    }

    const tabA = makePeer("tab_A")
    const tabB = makePeer("tab_B")

    // Tab A sets persona + text -> Tab B receives live over WS immediately
    tabA.client.upsertLocal(
      "d_shared1234",
      { personaId: "coder", text: "Hello" },
      { immediate: true },
    )
    expect(tabB.client.get("d_shared1234")?.personaId).toBe("coder")
    expect(tabB.client.get("d_shared1234")?.text).toBe("Hello")

    // Tab B goes offline, edits persona; Tab A edits text online -> reconnect merges both!
    tabB.setOpen(false)
    tabB.client.upsertLocal(
      "d_shared1234",
      { personaId: "researcher" },
      { immediate: true },
    )
    tabA.client.upsertLocal(
      "d_shared1234",
      { text: "Hello from A" },
      { immediate: true },
    )
    tabB.setOpen(true)
    expect(tabB.client.get("d_shared1234")?.personaId).toBe("researcher")
    expect(tabB.client.get("d_shared1234")?.text).toBe("Hello from A")
    expect(tabA.client.get("d_shared1234")?.personaId).toBe("researcher")
    expect(tabA.client.get("d_shared1234")?.text).toBe("Hello from A")

    // First-send race: HTTP consumeThreadDraft runs BEFORE an offline/late WS upsert arrives
    consumeThreadDraft(db, user.id, "d_fastsend99", hub)
    tabA.client.upsertLocal(
      "d_fastsend99",
      { text: "Should not resurrect" },
      { immediate: true },
    )
    expect(db.threadDraftById(user.id, "d_fastsend99")).toBeNull()
    expect(tabA.client.get("d_fastsend99")).toBeNull()

    // Remote delete notifies Tab B via subscribeRemoteDelete
    tabA.client.deleteLocal("d_shared1234")
    expect(tabB.client.get("d_shared1234")).toBeNull()
    expect(tabB.remoteDeleted).toContain("d_shared1234")

    // Desktop reset drops remaining synced drafts on connected clients
    tabA.client.upsertLocal(
      "d_before_reset",
      { text: "Wipe me", personaId: "coder" },
      { immediate: true },
    )
    expect(tabB.client.get("d_before_reset")).not.toBeNull()
    db.resetDesktopState(user.id)
    broadcastDraftsReset(hub, user.id)
    expect(tabA.client.list()).toHaveLength(0)
    expect(tabB.client.list()).toHaveLength(0)
  })
})
