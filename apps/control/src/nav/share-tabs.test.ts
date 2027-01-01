import { afterEach, beforeEach, expect, test } from "bun:test"
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { closeTab, matchTab, tabsLine } from "./chrome"
import { shareCommand } from "./share-tabs"
import { sweepZombies } from "./tab-sweep"

const source = "A".repeat(32)
const receiver = "B".repeat(32)
const scratch = "C".repeat(32)
const missing = "D".repeat(32)
const session = "test-share"
function page(id: string) {
  return {
    type: "page",
    id,
    title: `Private page ${missing}`,
    url: "https://example.test/page?secret=private",
    webSocketDebuggerUrl: `ws://127.0.0.1/ws/${id}`,
  }
}

function fixture() {
  const state = {
    epoch: "aabbccdd",
    ids: [source, receiver, scratch],
    closes: 0,
    rotate: false,
  }
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname
      if (path === "/json/version")
        return Response.json({
          webSocketDebuggerUrl: `ws://127.0.0.1/devtools/browser/${state.epoch}`,
        })
      if (path === "/json/list") {
        if (state.rotate) state.epoch = "12345678"
        return Response.json(state.ids.map(page))
      }
      if (path.startsWith("/json/close/")) state.closes++
      return new Response("unexpected", { status: 400 })
    },
  })
  return { state, server }
}

const savedHome = process.env.HOME
let home: string
let port: number
let browser: ReturnType<typeof fixture>
const command = (...args: string[]) => shareCommand(port, session, args)
const path = () => join(home, ".open-bot/devtools", session, "share-tabs.json")

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "share-tabs-"))
  process.env.HOME = home
  browser = fixture()
  port = Number(browser.server.port)
})

afterEach(() => {
  browser.server.stop(true)
  if (savedHome === undefined) delete process.env.HOME
  else process.env.HOME = savedHome
  rmSync(home, { recursive: true, force: true })
})

test("only two distinct exact live IDs can be reserved, with no page data on disk", async () => {
  for (const id of ["1", "Private", source, missing, ""]) {
    await expect(command("protect", source, id)).rejects.toThrow()
  }
  expect(matchTab([page(source)], missing)).toBeNull()
  await expect(command("status", "extra")).rejects.toThrow()
  await expect(command("protect", source, receiver, "extra")).rejects.toThrow()
  const pair = await command("protect", source, receiver)
  expect(pair).toEqual({
    protected: true,
    sourceId: source,
    receiverId: receiver,
    sourcePresent: true,
    receiverPresent: true,
  })
  expect(JSON.parse(readFileSync(path(), "utf8"))).toEqual({
    sourceId: source,
    receiverId: receiver,
    epoch: "aabbccdd",
  })
  expect(await command("protect", source, receiver)).toEqual(pair)
  expect(await shareCommand(port, "other", ["status"])).toMatchObject({
    protected: false,
  })
  await expect(command("protect", source, scratch)).rejects.toThrow(
    "Another pair",
  )
  await expect(command("release", receiver, source)).rejects.toThrow(
    "does not match",
  )
  expect(await command("status")).toEqual(pair)
})

test("reordering, --last, an implicit target and a missing partner cannot close either tab", async () => {
  await command("protect", source, receiver)
  browser.state.ids.reverse()
  const list = await tabsLine(port, session)
  expect(list.tabs.find((t) => t.id === source)?.shareRole).toBe("source")
  expect(list.tabs.find((t) => t.id === receiver)?.shareRole).toBe("receiver")
  for (const arg of ["", "1", "Private", source, receiver, missing]) {
    expect(await closeTab(port, session, arg, { last: true })).toMatchObject({
      refused: true,
      code: "share_protected",
      dispatch: "not_sent",
    })
  }
  browser.state.ids = [source]
  expect(await command("status")).toMatchObject({
    sourcePresent: true,
    receiverPresent: false,
  })
  expect(await closeTab(port, session, source, { last: true })).toMatchObject({
    code: "share_protected",
  })
  expect(browser.state.closes).toBe(0)
  expect(await command("release", source, receiver)).toEqual({
    protected: false,
    released: true,
  })
  expect(await closeTab(port, session, source)).toMatchObject({
    code: "last_tab",
  })
})

test("a sweep skips both reserved tabs, yet can remove an unrelated crashed tab", async () => {
  await command("protect", source, receiver)
  browser.state.ids.push(missing)
  const seen: string[] = []
  const result = await sweepZombies(
    port,
    {
      probe: async (_, target) => {
        seen.push(target.id)
        return target.id === scratch ? null : "unresponsive"
      },
      close: async () => true,
    },
    session,
  )
  expect(seen).toEqual([scratch, missing])
  expect(result.closed.map((t) => t.id)).toEqual([missing])
  expect(result.kept).toBe(3)
})

test("a browser replacement invalidates the pin and cannot inherit an in-flight request", async () => {
  browser.state.rotate = true
  await expect(command("protect", source, receiver)).rejects.toThrow("changed")
  expect(await command("status")).toMatchObject({ protected: false })
  browser.state.rotate = false
  await command("protect", source, receiver)
  browser.state.epoch = "88776655"
  expect(await command("status")).toEqual({
    protected: false,
    browserChanged: true,
  })
  await expect(command("release", source, receiver)).rejects.toThrow()
  await command("protect", receiver, scratch)
  expect(await command("status")).toMatchObject({
    sourceId: receiver,
    receiverId: scratch,
  })
})

test("cleanup fails closed on missing browser identity, corrupt state or a held screen", async () => {
  await command("protect", source, receiver)
  mkdirSync(join(home, ".open-bot/vnc"))
  const hold = join(home, ".open-bot/vnc", `${session}.hold`)
  writeFileSync(hold, "")
  await expect(command("release", source, receiver)).rejects.toThrow(
    "unavailable",
  )
  rmSync(hold)
  browser.state.epoch = ""
  await expect(closeTab(port, session, source)).rejects.toThrow(
    "verify the browser",
  )
  writeFileSync(path(), "invalid")
  await expect(closeTab(port, session, receiver)).rejects.toThrow(
    "Invalid tab protection",
  )
  await expect(sweepZombies(port, {}, session)).rejects.toThrow(
    "Invalid tab protection",
  )
  expect(browser.state.closes).toBe(0)
})
