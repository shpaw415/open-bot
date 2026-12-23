import { afterEach, expect, test } from "bun:test"
import { sha256 } from "../passwords"
import { account, personalMemory } from "./event-test-support"
import { fixture } from "./fixture.test-support"
import { handoffAccess, matchesHandoffWorkspace } from "./handoff"
import { handoffUri, matchesHandoffMemory } from "./memory"
import { binding } from "./protocol"

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const close of cleanups.splice(0)) close()
})

function setup() {
  const { db, store, request, close } = fixture()
  cleanups.push(close)
  const owner = "bob"
  account(db, owner)
  personalMemory(db, owner)
  store.register({
    id: "next",
    region: "east",
    kinds: ["desktop"],
    cpuMillis: 8000,
    memoryMiB: 16384,
    diskMiB: 10000,
    volumeSlots: 3,
  })
  const volumes = ["profile", "tools", "index"]
  const { placement } = store.reserve(
    {
      ...request,
      owner,
      workload: owner,
      volumes,
      pinnedNode: null,
      generation: "old",
    },
    ["node"],
  )
  store.desktopIntent(placement, "sleeping")
  store.observe("node", "old", "sleeping", "sleeping", 1)
  const reserved = store.reserveMove(
    {
      owner,
      source: "old",
      generation: "new",
      revision: 1,
      node: "node",
      destination: "next",
      home: "profile",
      usrLocal: "tools",
      personalMemory: "index",
    },
    ["next"],
  )
  store.stopped("node", "old")
  const { move } = store.commitMove(
    {
      ...reserved.move,
      detached: volumes,
      sourceRemoved: true,
      destinationVerified: true,
    },
    ["next"],
  )
  const row = store.started("next", "new")
  const digest = binding(row)
  const services = {
    chat: "/chat",
    memory: "/memory",
    screen: "/screen",
    files: "/files",
  }
  const grant = {
    owner,
    generation: "new",
    digest,
    lifecycle: "/lifecycle",
    services,
  }
  const host = {
    node: "next",
    grants: [grant],
    port: 2222,
    address: "127.0.0.1",
    knownHosts: "/known",
    user: "pilot",
  }
  const approval = {
    move,
    digest,
    revision: 0,
    expiresAt: Date.now() + 60000,
    workspaceSha256: sha256("file"),
    memorySha256: sha256("memory"),
  }
  let allowed = true
  const access = (value: unknown = approval) =>
    handoffAccess(db, [host], value, () => allowed)
  return {
    db,
    store,
    row,
    move,
    grant,
    approval,
    access,
    withdraw: () => {
      allowed = false
    },
  }
}

test("requires the committed row, role mapping, current revision, dedicated keys and independent expiring fingerprints", () => {
  const { access, grant, approval, move } = setup()
  expect(access().authorized()).toBe(true)
  for (const patch of [
    { move: { ...move, state: "reserved" } },
    { move: { ...move, source: "earlier" } },
    { move: { ...move, home: move.usrLocal, usrLocal: move.home } },
    { revision: 2 },
    { digest: "0".repeat(64) },
    { extra: true },
    { workspaceSha256: approval.memorySha256 },
    { memorySha256: "short" },
    { expiresAt: Date.now() - 1 },
    { expiresAt: Date.now() + 16 * 60_000 },
  ])
    expect(() => access({ ...approval, ...patch })).toThrow()
  grant.services.files = grant.services.memory
  expect(() => access()).toThrow()
  Reflect.deleteProperty(grant.services, "files")
  expect(() => access()).toThrow()
})

test("a revoked check stays withdrawn through re-enable and cannot follow a later revision", () => {
  const { access, db, store, row } = setup()
  const check = access()
  db.setDisabled("bob", true)
  expect(check.authorized()).toBe(false)
  db.setDisabled("bob", false)
  expect(check.authorized()).toBe(false)
  const before = access()
  store.desktopIntent(row, "sleeping")
  expect(before.authorized()).toBe(false)
  expect(() => access()).toThrow()
})

test("withdrawal, team mode and provider changes retire a running check", () => {
  const { access, db, withdraw } = setup()
  const probe = access()
  db.setSetting("team_config", JSON.stringify({ mode: "team" }))
  expect(probe.authorized()).toBe(false)
  db.setSetting("team_config", JSON.stringify({ mode: "personal" }))
  const next = access()
  const provider = db.getVikingProvider("bob")
  if (!provider) throw Error("missing fixture provider")
  db.setUserVikingProvider("bob", { ...provider, embedModel: "replacement" })
  expect(next.authorized()).toBe(false)
  const last = access()
  withdraw()
  expect(last.authorized()).toBe(false)
})

test("only one exact indexed personal marker counts, with every hit scoped and checked", () => {
  const marker = `Open Bot handoff ${crypto.randomUUID()}`
  const hit = { uri: handoffUri, abstract: marker }
  const matches = (...memories: unknown[]) =>
    matchesHandoffMemory(
      { status: "ok", result: { memories } },
      sha256(marker),
      ["secret"],
    )
  expect(matches(hit)).toBe(true)
  expect(matches()).toBe(false)
  expect(matches(hit, hit)).toBe(false)
  expect(matches({ ...hit, abstract: `${marker} ` })).toBe(false)
  expect(matches({ ...hit, uri: `${handoffUri}x` })).toBe(false)
  expect(matches({ uri: handoffUri, content: marker })).toBe(false)
  expect(() =>
    matches(hit, { ...hit, uri: "viking://user/other/memories/example.md" }),
  ).toThrow()
  expect(() => matches(hit, { ...hit, abstract: "secret" })).toThrow()
  expect(() => matches(...Array(7).fill(hit))).toThrow()
})

test("workspace bytes must be an independent lowercase UUID v4 even if the supplied hashes match", () => {
  const nonce = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
  const check = (value: string, memory = crypto.randomUUID()) =>
    matchesHandoffWorkspace(
      Buffer.from(value),
      sha256(value),
      sha256(`Open Bot handoff ${memory}`),
    )
  expect(check(nonce)).toBe(true)
  expect(check(nonce, nonce)).toBe(false)
  for (const invalid of [
    nonce.toUpperCase(),
    nonce.replace("-4", "-5"),
    `${nonce}\n`,
    "x".repeat(36),
  ])
    expect(check(invalid)).toBe(false)
})
