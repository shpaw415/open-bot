import { describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openDatabase } from "@open-bot/db"
import {
  capturePath,
  evictionPlan,
  holdFile,
  holdSystemLine,
  parseScreenList,
  pickDisplay,
  rfbPortFor,
  screenHoldScript,
  screenSessionId,
  screensToStop,
  threadScreenCap,
  vncHost,
  vncSystemLine,
  vncViewPath,
} from "./screens"

describe("thread screens", () => {
  test("session ids are token-safe", () => {
    expect(screenSessionId("ses_abc-1")).toBe("ses_abc-1")
    expect(screenSessionId("  ses_ok  ")).toBe("ses_ok")
    expect(screenSessionId("ses:bad")).toBeNull()
    expect(screenSessionId("../etc")).toBeNull()
    expect(screenSessionId("")).toBeNull()
  })

  test("ports and the system line name one host", () => {
    expect(rfbPortFor(2)).toBe(5902)
    expect(vncHost(5902)).toBe("computer::5902")
    const line = vncSystemLine("ses_abc", 5904)
    expect(line).toContain("computer::5904")
    expect(line).toContain("ob-vnc --session ses_abc")
    expect(line).toContain("ob-vnc paste")
    expect(line).toContain("xclip")
    expect(line).toContain("ob-nav --session ses_abc")
    expect(line).toContain("ob-chrome --session ses_abc navigate")
    expect(line).toContain("Complete authorized steps yourself")
    expect(line).toContain("ob-chrome --session ses_abc share protect SOURCE_ID RECEIVER_ID")
    expect(line).toContain("ob-vnc --session ses_abc --dialog")
    expect(line).toContain("Never approve personal device capture")
    expect(line).toContain("newtab")
    expect(line).toContain("closetab")
    expect(line).toContain("ob-app --session ses_abc")
    expect(line).toContain("ob-app launch chrome")
    expect(line).toContain(capturePath(5904))
    expect(line).toContain("$OPEN_BOT_VNC")
    expect(line).toContain("![screen](open-bot://screen)")
    expect(line).toContain("credentials you already know and are authorized to use")
    expect(line).toContain("Never ask for passwords, codes or cookies")
    expect(line).toContain("only the original foreground conversation may hand over VNC")
    expect(line).toContain("Workers and council members report the site and blocker")
    expect(line).toContain("Scheduled jobs leave a note")
    expect(line).not.toContain("For background work use ob-ask attention")
    expect(line).toContain("Stop until control returns")
    expect(line).toContain("overrides the usual sign-in rules")
    expect(line).toContain("ob-secret cancel REQUEST_ID")
    expect(line).not.toContain("login --")
    expect(line).not.toContain("vault instructions")
    expect(line).toContain("yours to click")
    expect(line).toContain("two clicks at most")
    expect(line).toContain("never solve or bypass those")
    expect(line).not.toContain("never solved, clicked")
    expect(line).toContain("takes control")
    expect(line).toContain("blank page")
    expect(line).toContain("Do not call the screen dark")
    expect(holdSystemLine()).toContain("user holds this screen")
    expect(holdFile("ses_abc")).toBe("/home/agent/.open-bot/vnc/ses_abc.hold")
    expect(vncViewPath("ses_abc")).toBe("desktop/view/websockify?token=ses_abc")
  })

  test("VNC handover waits for tools, rejects active recordings and preserves other holds", async () => {
    const home = mkdtempSync(join(tmpdir(), "screen-hold-"))
    const base = join(home, "thread")
    const rec = join(home, ".open-bot/recordings/thread/current.json")
    const script = screenHoldScript
      .replaceAll("/run/open-bot/screens/.commands", home)
      .replaceAll("/run/open-bot/screens", home)
      .replaceAll("/opt/open-bot", home)
    const run = (action: string) => Bun.spawn([
      "sh", "-ec", script,
      "sh", base, "thread", action, "legacy", "2",
    ], { env: { ...process.env, HOME: home, PATH: home + ":" + process.env.PATH } })
    try {
      mkdirSync(join(home, ".config"))
      writeFileSync(base + ".lock", "")
      writeFileSync(join(home, ".display-2.lock"), "")
      mkdirSync(base)
      mkdirSync(join(home, "cdp"))
      mkdirSync(join(home, "vnc"))
      writeFileSync(join(home, "cdp/thread"), "9224")
      writeFileSync(join(home, "vnc/thread"), "computer::5902")
      writeFileSync(join(home, "screen-ticket.sh"),
        readFileSync(join(import.meta.dir, "../../../images/opencode/screen-ticket.sh"), "utf8")
          .replaceAll("/run/open-bot/screens", home)
          .replaceAll("/home/agent/.open-bot", home))
      const listing = join(home, "screen-list.sh")
      const owner = (id: string) => writeFileSync(listing, `#!/bin/sh
echo "${id} 2 0"
`, { mode: 0o700 })
      owner("thread")
      const started = readFileSync(`/proc/${process.pid}/stat`, "utf8").split(" ")[21]
      const ready = `legacy ready ${process.pid} ${started} 2`
      writeFileSync(base + ".ticket", ready)
      expect(await run("take").exited).toBe(42) // missing display claim
      writeFileSync(join(base, "display"), "3")
      expect(await run("take").exited).toBe(42)
      writeFileSync(join(base, "display"), "2")
      owner("another")
      expect(await run("take").exited).toBe(42)
      owner("thread")
      for (const stale of [
        "stopped", "enrolled", ready.replace("ready", "pending"),
        ready.replace("legacy", "other"), ready.slice(0, -1) + "3",
        `legacy ready ${process.pid} 0 2`, "legacy ready 99999999 12 2",
      ]) {
        writeFileSync(base + ".ticket", stale)
        expect(await run("take").exited).not.toBe(0)
        expect(existsSync(base + ".hold")).toBe(false)
      }
      writeFileSync(base + ".ticket", ready)
      const command = Bun.spawn([
        "sh", "-ec", 'exec 7<"$1.lock"; flock -s 7; echo ready; read done',
        "sh", base,
      ], { stdin: "pipe", stdout: "pipe" })
      const reader = command.stdout.getReader()
      expect((await reader.read()).done).toBe(false)
      const take = run("take")
      await Bun.sleep(80)
      expect(existsSync(base + ".hold")).toBe(false)
      command.stdin.write("done\n")
      await command.stdin.end()
      expect(await command.exited).toBe(0)
      expect(await take.exited).toBe(0)
      expect(existsSync(base + ".hold")).toBe(true)
      // The home survives a container restart. The per-screen lock and
      // ticket do not. Only a manual hold can be returned without them.
      rmSync(base + ".lock")
      writeFileSync(base + ".ticket", "blocked")
      expect(await run("release").exited).not.toBe(0)
      rmSync(base + ".ticket")
      writeFileSync(base + ".login", "{}")
      expect(await run("release").exited).not.toBe(0)
      expect(existsSync(base + ".hold")).toBe(true)
      rmSync(base + ".login")
      expect(await run("release").exited).toBe(0)
      expect(existsSync(base + ".hold-ended")).toBe(true)
      expect(existsSync(base + ".hold")).toBe(false)
      expect(await run("take").exited).not.toBe(0)
      writeFileSync(base + ".lock", "")
      writeFileSync(base + ".ticket", ready)
      mkdirSync(join(home, ".open-bot/recordings/thread"), { recursive: true })
      writeFileSync(rec, "{}")
      writeFileSync(join(home, "ob-record"), `#!/bin/sh
echo '{"recording":true}'
`, { mode: 0o700 })
      expect(await run("take").exited).not.toBe(0)
      expect(existsSync(base + ".hold")).toBe(false)
      writeFileSync(base + ".hold", "other")
      expect(await run("release").exited).not.toBe(0)
      expect(readFileSync(base + ".hold", "utf8")).toBe("other")
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  test("cap stays inside the display range", () => {
    expect(threadScreenCap(3)).toBe(3)
    expect(threadScreenCap(0)).toBe(1)
    expect(threadScreenCap(99)).toBe(8)
  })

  test("list parser skips junk", () => {
    expect(parseScreenList("ses_a 2\n\nbad:id 3\nses_b 9\nses_c 1\n")).toEqual([
      { sessionId: "ses_a", display: 2 },
      { sessionId: "ses_b", display: 9 },
    ])
  })

  test("list parser reads the last-active stamp", () => {
    expect(
      parseScreenList("ses_a 2 1760000000\nses_b 3 0\nses_c 4 junk\n"),
    ).toEqual([
      { sessionId: "ses_a", display: 2, lastActive: 1760000000 },
      { sessionId: "ses_b", display: 3 },
      { sessionId: "ses_c", display: 4 },
    ])
  })

  test("lru stops the oldest until one slot is free", () => {
    const alive = [
      { sessionId: "c", lastActiveAt: 30 },
      { sessionId: "a", lastActiveAt: 10 },
      { sessionId: "b", lastActiveAt: 20 },
    ]
    expect(screensToStop(alive, 3)).toEqual(["a"])
    expect(screensToStop(alive.slice(0, 2), 3)).toEqual([])
    expect(
      screensToStop(
        [
          { sessionId: "b", lastActiveAt: 1 },
          { sessionId: "a", lastActiveAt: 1 },
        ],
        1,
      ),
    ).toEqual(["a", "b"])
  })

  test("eviction fails closed when the busy check is unavailable", () => {
    const alive = [
      { sessionId: "c", lastActiveAt: 30 },
      { sessionId: "a", lastActiveAt: 10 },
    ]
    expect(evictionPlan(alive, 2, null)).toEqual([])
    expect(evictionPlan(alive, 2, ["c"])).toEqual(["a"])
    expect(evictionPlan(alive, 2, ["a", "c"])).toEqual([])
    expect(evictionPlan(alive, 1, null)).toEqual([])
    // Freeing only one slot cannot fit a new screen under cap=1 while a
    // protected existing screen remains. Refuse without evicting anything.
    expect(evictionPlan(alive, 1, ["a"])).toEqual([])
  })

  test("display pick reuses a free preferred number", () => {
    expect(pickDisplay([3], 2)).toBe(2)
    expect(pickDisplay([2], 2)).toBe(3)
    expect(pickDisplay([2, 3, 4, 5, 6, 7, 8, 9], null)).toBeNull()
  })

  test("screen rows round-trip", () => {
    const db = openDatabase(
      join(mkdtempSync(join(tmpdir(), "ob-")), "bot.sqlite"),
    )
    db.upsertThreadScreen({
      userId: "u",
      sessionId: "ses_a",
      display: 2,
      rfbPort: 5902,
      lastActiveAt: 1,
    })
    db.upsertThreadScreen({
      userId: "u",
      sessionId: "ses_a",
      display: 4,
      rfbPort: 5904,
      lastActiveAt: 2,
    })
    expect(db.threadScreen("u", "ses_a")).toEqual({
      userId: "u",
      sessionId: "ses_a",
      display: 4,
      rfbPort: 5904,
      lastActiveAt: 2,
    })
    expect(db.threadScreens("u")).toHaveLength(1)
    db.clearThreadScreen("u", "ses_a")
    expect(db.threadScreen("u", "ses_a")).toBeNull()
  })
})
