import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fixture } from "./fixture.test-support"
import { binding } from "./protocol"
import { parseRoute, routeCommand } from "./route-protocol"
import { desktopRoutes } from "./routes"
import { routeTarget } from "./serve-route"

const cleanup: (() => void)[] = []
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close()
})
const peer = {
  address: "127.0.0.1",
  port: 22,
  user: "test",
  identity: "/test",
  knownHosts: "/known",
}
const access = {
  owner: "alice",
  generation: "wake1",
  service: "chat" as const,
  authorized: () => true,
  signal: new AbortController().signal,
}

function setup() {
  const f = fixture()
  cleanup.push(f.close)
  f.store.started("node", "wake1")
  return f
}

test("the forced key binds a fixed service to one intact generation", () => {
  const { placement } = setup()
  const dir = mkdtempSync(join(tmpdir(), "ob-route-"))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  const grant = {
    binding: binding(placement),
    agent: "a".repeat(64),
    memory: "b".repeat(64),
    screen: "c".repeat(64),
  }
  writeFileSync(join(dir, "grant.json"), JSON.stringify(grant))
  const lock = join(dir, "lifecycle.lock")
  writeFileSync(lock, grant.binding)
  const { line } = routeCommand(placement, "chat")
  const target = routeTarget(dir, line, "chat")
  expect(target).toMatchObject({ port: 4096, id: grant.agent })
  expect(() => routeTarget(dir, line, "memory")).toThrow()
  const hold = routeCommand(placement, "hold").line
  expect(routeTarget(dir, hold, "hold")).toMatchObject({
    port: null,
    id: grant.agent,
  })
  expect(() => routeTarget(dir, hold, "screen")).toThrow()
  expect(() => routeTarget(dir, line, "hold")).toThrow()
  const preview = routeCommand(placement, "preview").line
  expect(() => routeTarget(dir, preview, "chat")).toThrow()
  expect(() => routeTarget(dir, line, "preview")).toThrow()
  expect(routeTarget(dir, preview, "preview")).toMatchObject({
    port: 4700,
    id: grant.agent,
  })
  const page = routeCommand(placement, "page").line
  expect(() => routeTarget(dir, page, "preview")).toThrow()
  expect(() => routeTarget(dir, preview, "page")).toThrow()
  expect(routeTarget(dir, page, "page")).toMatchObject({
    port: 4740,
    id: grant.agent,
  })
  const files = routeCommand(placement, "files").line
  const uploads = routeCommand(placement, "uploads").line
  expect(() => routeTarget(dir, uploads, "files")).toThrow()
  expect(() => routeTarget(dir, files, "uploads")).toThrow()
  expect(routeTarget(dir, uploads, "uploads")).toMatchObject({
    port: null,
    id: grant.agent,
    service: "uploads",
  })
  expect(() => routeTarget(dir, line, "files")).toThrow()
  expect(() => routeTarget(dir, files, "chat")).toThrow()
  expect(routeTarget(dir, files, "files")).toMatchObject({
    port: null,
    id: grant.agent,
  })
  expect(() =>
    routeTarget(
      dir,
      routeCommand({ ...placement, generation: "old" }, "chat").line,
      "chat",
    ),
  ).toThrow()
  for (const bad of [
    `${line} extra`,
    line.replace("chat", "constructor"),
    `${line}\n`,
    line.replace("chat", "127.0.0.1:80"),
  ]) {
    expect(() => parseRoute(bad, "chat")).toThrow()
  }
  expect(() =>
    routeCommand({ ...placement, volumes: ["a", "b"] }, "memory"),
  ).toThrow()
  writeFileSync(lock, `${grant.binding}X`)
  expect(() => target.check()).toThrow()
  expect(() => routeTarget(dir, line, "chat")).toThrow()
})

test("no peer lookup before ownership, authorization and readiness checks", async () => {
  const { placement, store } = setup()
  let attempts = 0
  const router = desktopRoutes(store, () => {
    attempts++
    throw Error("unexpected")
  })
  for (const change of [
    { owner: "eve" },
    { generation: "wrong" },
    { signal: AbortSignal.abort() },
    { authorized: () => false },
  ]) {
    await expect(router.open({ ...access, ...change })).rejects.toThrow()
  }
  store.observe(placement.node, placement.generation, "running", "partial")
  await expect(router.open(access)).rejects.toThrow()
  store.started(placement.node, placement.generation)
  store.stop(placement.node, placement.generation)
  await expect(router.open(access)).rejects.toThrow()
  expect(attempts).toBe(0)
})

test("peer exit reclaims idle slots, rejects writes and preserves the final chunk", async () => {
  const { store } = setup()
  let exited: Promise<number> | undefined
  const router = desktopRoutes(
    store,
    () => peer,
    (_, line) => {
      const { nonce } = parseRoute(line, "chat")
      const child = Bun.spawn(["/usr/bin/printf", "%s\\nfinal", nonce], {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "ignore",
      })
      exited = child.exited
      return child
    },
  )
  cleanup.push(router.shutdown)
  const stream = await router.open(access)
  await exited
  expect(router.activeCount).toBe(0)
  await expect(stream.write(Buffer.from("late"))).rejects.toThrow()
  expect(Buffer.from((await stream.read()) ?? []).toString()).toBe("final")
  expect(await stream.read()).toBeNull()
})

test("a retired generation cannot deliver buffered application bytes", async () => {
  const { store, placement, request } = setup()
  const router = desktopRoutes(
    store,
    () => peer,
    (_, line) =>
      Bun.spawn(
        ["/usr/bin/printf", "%s\\nprivate", parseRoute(line, "chat").nonce],
        { stdin: "pipe", stdout: "pipe", stderr: "ignore" },
      ),
  )
  cleanup.push(router.shutdown)
  const stream = await router.open(access)
  store.stop(placement.node, placement.generation)
  store.removed(placement.node, placement.generation)
  store.reserve({ ...request, generation: "wake2" }, ["node"])
  await expect(stream.read()).rejects.toThrow()
  await expect(router.open(access)).rejects.toThrow()
})
