import { expect, test } from "bun:test"
import type { HubSocket } from "../events"
import { fleetEvents } from "./fleet-events"

function setup() {
  const sockets = new Map<string, HubSocket>()
  let clock = 0
  const blocked = new Set<string>()
  const live = fleetEvents(
    {
      attach(socket, owner) {
        expect(sockets.has(owner)).toBe(false)
        sockets.set(owner, socket)
        socket.send('{"type":"opencode.up"}')
        return true
      },
      detach(socket) {
        for (const [owner, existing] of sockets)
          if (socket === existing) sockets.delete(owner)
      },
    },
    (thread) => !blocked.has(thread),
    () => clock,
  )
  function open(owner: string, thread: string) {
    return live.open({ kind: "events", userId: owner }, thread)
  }
  function view(owner: string, thread: string) {
    const key = open(owner, thread)
    if (!key) throw new Error("Expected an active view")
    return { key, pulse: () => live.pulse(owner, key) }
  }
  function emit(owner: string, type: string, properties: unknown = {}) {
    const socket = sockets.get(owner)
    if (!socket) throw new Error("Missing stream")
    socket.send(JSON.stringify({ type, properties }))
  }
  return {
    sockets,
    live,
    open,
    view,
    emit,
    blocked,
    advance: (ms: number) => {
      clock += ms
    },
  }
}

test("only matching conversation changes renew the opaque marker shared by tabs", () => {
  const { sockets, live, view, emit } = setup()
  const first = view("alice", "ses_demo")
  const tab = view("alice", "ses_demo")
  const other = view("alice", "ses_other")
  const bob = view("bob", "ses_demo")
  expect(sockets.size).toBe(2)
  expect(tab.key).toBe(first.key)
  expect(live.pulse("bob", first.key)).toBe("expired")
  const unchanged = [other.pulse(), bob.pulse()]
  const initial = first.pulse()
  emit("alice", "file.edited", { sessionID: "ses_demo" })
  emit("alice", "message.updated", { info: { sessionID: 42 } })
  emit("alice", "permission.asked", { sessionID: "ses_demo" })
  expect(first.pulse()).toBe(initial)
  for (const [type, properties] of [
    ["message.updated", { info: { sessionID: "ses_demo" } }],
    [
      "message.part.updated",
      { part: { sessionID: "ses_demo", text: "private" } },
    ],
    ["message.part.removed", { sessionID: "ses_demo" }],
    ["message.removed", { sessionID: "ses_demo" }],
    ["session.updated", { info: { id: "ses_demo" } }],
    ["session.deleted", { info: { id: "ses_demo" } }],
    ["session.idle", { sessionID: "ses_demo" }],
    ["session.status", { sessionID: "ses_demo" }],
    ["session.error", { sessionID: "ses_demo" }],
  ] as const) {
    const previous = first.pulse()
    for (let i = 0; i < 20; i++) emit("alice", type, properties)
    const next = first.pulse()
    expect(next).not.toBe(previous)
    expect(next).toMatch(/^[a-f0-9-]{36}$/)
    expect(tab.pulse()).toBe(next)
    expect([other.pulse(), bob.pulse()]).toEqual(unchanged)
  }
  const last = first.pulse()
  emit("alice", "opencode.down")
  expect(first.pulse()).toBe("offline")
  emit("alice", "opencode.up")
  expect(first.pulse()).not.toBe(last)
  expect(other.pulse()).not.toBe(unchanged[0])
  expect(bob.pulse()).toBe(unchanged[1])
})

test("leases expire independently and close on sandbox reassignment, logout or shutdown", () => {
  const { sockets, live, view, advance, blocked } = setup()
  const first = view("alice", "ses_demo")
  const other = view("alice", "ses_other")
  const bob = view("bob", "ses_demo")
  advance(5000)
  other.pulse()
  bob.pulse()
  advance(2000)
  expect(first.pulse()).toBe("expired")
  live.sweep(() => true)
  expect(sockets.size).toBe(2)
  blocked.add("ses_other")
  expect(other.pulse()).toBe("expired")
  expect(sockets.has("alice")).toBe(false)
  const fresh = view("alice", "ses_demo")
  expect(fresh.key).not.toBe(first.key)
  live.sweep((owner) => owner !== "bob")
  expect(bob.pulse()).toBe("expired")
  advance(7000)
  live.sweep(() => true)
  expect(sockets.size).toBe(0)
  view("alice", "ses_demo")
  sockets.get("alice")?.close?.()
  expect(sockets.size).toBe(0)
  view("bob", "ses_demo")
  live.sweep(() => false)
  expect(sockets.size).toBe(0)
})

test("stream and thread bounds preserve read capacity", () => {
  const { live, open, view } = setup()
  for (let i = 0; i < 24; i++) view(String(i), "ses_demo")
  expect(open("24", "ses_demo")).toBeNull()
  for (let i = 0; i < 7; i++) view("0", `ses_${i}`)
  expect(open("0", "ses_over")).toBeNull()
  view("0", "ses_demo")
  live.sweep((owner) => owner === "0")
  view("24", "ses_demo")
})
