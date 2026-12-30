import { expect, test } from "bun:test"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"
import { evaluate, listPageTargets, openSocket, readActiveTabId } from "./cdp"
import { DesktopGuide } from "./desktop-guided"
import { loginTicketMatches } from "./login-epoch"
import { desktopTab } from "./desktop-login"
import {
  desktopSite,
  loginLanding,
  reviewStamp,
  taskLanding,
} from "./desktop-login-sites"

const origins = [
  "www.facebook.com",
  "www.amazon.com",
  "www.amazon.ca",
  "accounts.google.com",
]

test("desktop sign-in only selects the pinned service and returns to its own origin", () => {
  for (const host of origins) {
    const site = desktopSite("https://" + host)!
    expect(new URL(site.entry).hostname).toBe(host)
    expect(loginLanding(site, site.entry)).toBe("stillSigningIn")
    expect(loginLanding(site, site.landing)).toBe("home")
    expect(loginLanding(site, site.origin + ".example.org/")).toBe("wrongPage")
    expect(desktopSite(site.origin + ".example.org")).toBeUndefined()
    expect(desktopSite("http://" + host)).toBeUndefined()
  }
  const google = desktopSite("https://accounts.google.com")!
  expect(
    taskLanding(google, "https://myaccount.google.com/u/1/home?x=secret"),
  ).toBe("https://myaccount.google.com/u/1/")
  expect(taskLanding(google, "https://myaccount.google.com/?authuser=2")).toBe(
    "https://myaccount.google.com/u/2/",
  )
  for (const path of [
    "u/1home",
    "u/1234/",
    "?authuser=user%40example.org",
    "u/1/?authuser=2",
    "?authuser=1&authuser=0",
  ]) {
    expect(loginLanding(google, google.landing + path)).toBe("wrongPage")
    expect(() => taskLanding(google, google.landing + path)).toThrow()
  }
  expect(
    loginLanding(desktopSite("https://amazon.ca")!, "https://www.amazon.com/"),
  ).toBe("wrongPage")
  expect(
    loginLanding(
      desktopSite("https://google.com")!,
      "https://accounts.google.com/v3/signin/challenge",
    ),
  ).toBe("stillSigningIn")
  expect(
    loginLanding(
      desktopSite("https://facebook.com")!,
      "https://www.facebook.com/checkpoint/",
    ),
  ).toBe("stillSigningIn")
})

test("desktop login rejects replaced profile, processes, displays and blocked tickets", () => {
  const epoch = crypto.randomUUID()
  const record = (pid: string) =>
    pid + " (chrome ) app) S " + "0 ".repeat(18) + "456 1"
  const ticket = epoch + " pending 123 456 2"
  expect(loginTicketMatches(ticket, epoch, 9224, record)).toBe(true)
  expect(loginTicketMatches(ticket, crypto.randomUUID(), 9224, record)).toBe(
    false,
  )
  expect(loginTicketMatches(ticket, "", 9224, record)).toBe(false)
  expect(loginTicketMatches(ticket, epoch, 9225, record)).toBe(false)
  expect(
    loginTicketMatches(ticket.replace("456", "457"), epoch, 9224, record),
  ).toBe(false)
  expect(loginTicketMatches("blocked", epoch, 9224, record)).toBe(false)
  expect(loginTicketMatches("legacy ready 123 456 2", "", 9224, record)).toBe(
    true,
  )
})

test("recovery only removes a matching orphaned sign-in hold", async () => {
  const home = mkdtempSync("/tmp/ob-desktop-hold-")
  const before = process.env.HOME
  const session = "ses_login"
  const hold = join(home, ".open-bot/vnc", session + ".hold")
  mkdirSync(join(home, ".open-bot/vnc"), { recursive: true })
  process.env.HOME = home
  const id = crypto.randomUUID()
  const runtime = { port: () => 9224, recording: () => false }
  try {
    for (const owner of ["", crypto.randomUUID(), id]) {
      writeFileSync(hold, owner)
      expect(
        await desktopTab(
          "cancel",
          session,
          id,
          desktopSite("https://www.amazon.com")!,
          runtime,
        ),
      ).toBe("cancelled")
      expect(existsSync(hold)).toBe(owner !== id)
    }
  } finally {
    if (before) process.env.HOME = before
    else delete process.env.HOME
    rmSync(home, { recursive: true, force: true })
  }
})

// Start Chrome directly. Playwright forces document.hasFocus() even on
// background tabs, hiding mistakes when checking who has the screen.
test.skipIf(process.env.TEST_DESKTOP_LOGIN !== "1")(
  "regular Chrome preserves the profile and original tab through each provider handback",
  async () => {
    const home = mkdtempSync("/tmp/ob-desktop-login-")
    const before = process.env.HOME
    const session = "ses_login"
    const file = join(home, ".open-bot/vnc", session)
    const profile = join(home, "profile")
    mkdirSync(join(home, ".open-bot/vnc"), { recursive: true })
    process.env.HOME = home
    const fixture = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () =>
        new Response("<main>Fixture</main>", {
          headers: { "Content-Type": "text/html" },
        }),
    })
    const chrome = Bun.spawn(
      [
        process.env.CHROMIUM_EXECUTABLE_PATH || "/usr/bin/google-chrome",
        "--disable-search-engine-choice-screen",
        "--password-store=basic",
        "--disable-background-networking",
        "--disable-features=HttpsUpgrades",
        "--no-first-run",
        "--no-default-browser-check",
        "--no-sandbox",
        "--user-data-dir=" + profile,
        "--remote-debugging-port=0",
        "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
        ...(!process.env.DISPLAY ? ["--headless"] : []),
        "about:blank",
      ],
      { stderr: "ignore", stdout: "ignore" },
    )
    const until = async (ready: () => boolean | Promise<boolean>) => {
      for (let i = 0; i < 120; i++) {
        if (await ready()) return
        await Bun.sleep(50)
      }
      throw Error("Chrome timed out")
    }
    try {
      const active = join(profile, "DevToolsActivePort")
      await until(
        () =>
          existsSync(active) &&
          /^[1-9]\d{0,4}\n/.test(readFileSync(active, "utf8")),
      )
      const port = Number(readFileSync(active, "utf8").split("\n")[0])
      const runtime = { port: () => port, recording: () => false }
      const pages = () => listPageTargets(port)
      await until(async () => (await pages()).length > 0)
      const original = await openSocket(
        (await pages())[0]!.webSocketDebuggerUrl,
      )
      await evaluate(original, "document.body.innerHTML='<input value=draft>'")
      for (const host of [
        ...origins,
        "github.com",
        "store.steampowered.com",
        "steamcommunity.com",
        "help.steampowered.com",
      ]) {
        const id = crypto.randomUUID()
        const pinned = desktopSite("https://" + host)!
        const origin = fixture.url.origin
        const site = {
          ...pinned,
          origin,
          entry: origin + new URL(pinned.entry).pathname,
          login: pinned.login?.map((rule) => ({ ...rule, origin })),
          landing: origin + "/",
        }
        const cmd = (action: string) =>
          desktopTab(action, session, id, site, runtime)
        expect(
          await desktopTab("open", session, id, site, {
            ...runtime,
            recording: () => true,
          }),
        ).toBe("recording")
        expect(existsSync(file + ".hold")).toBe(false)
        expect(await cmd("open")).toBe("desktop")
        expect(await cmd("open")).toBe("busy")
        expect(readFileSync(file + ".hold", "utf8")).toBe(id)
        expect(
          await desktopTab(
            "cancel",
            session,
            crypto.randomUUID(),
            site,
            runtime,
          ),
        ).toBe("interrupted")
        expect(
          await desktopTab("finish", session, id, site, {
            ...runtime,
            epoch: crypto.randomUUID(),
          }),
        ).toBe("interrupted")
        const target = JSON.parse(readFileSync(file + ".login", "utf8")).target
        const login = async () => (await pages()).find((t) => t.id === target)
        await until(async () => (await login())?.url === site.entry)
        const tab = await openSocket((await login())!.webSocketDebuggerUrl)
        const preview = async () => {
          const guide = new DesktopGuide(site, port, target, () => true)
          try {
            return await guide.run({ action: "review" })
          } finally {
            guide.close()
          }
        }
        expect((await preview()).error).toBe(
          host === "accounts.google.com" ? "wrongPage" : "stillSigningIn",
        )
        await tab.call("Page.navigate", { url: origin + "/unrelated" })
        await until(async () => (await login())?.url === origin + "/unrelated")
        expect((await preview()).error).toBe("wrongPage")
        await tab.call("Page.navigate", { url: site.landing })
        await until(
          async () =>
            (await login())?.url === site.landing &&
            (await evaluate(
              tab,
              "document.readyState==='complete' && location.pathname==='/'",
            )) === true,
        )
        await evaluate(tab, "document.body.innerHTML='<input type=password>'")
        expect((await preview()).error).toBe("stillSigningIn")
        await evaluate(
          tab,
          "document.body.innerHTML='<main>Account</main>'; localStorage.setItem('fixture', 'owner-session')",
        )
        if (host === "github.com") {
          expect((await preview()).error).toBe("stillSigningIn")
          await evaluate(
            tab,
            "document.body.innerHTML='<header><button hidden data-login>Account</button></header>'",
          )
          expect((await preview()).error).toBe("stillSigningIn")
          await evaluate(tab, "document.querySelector('button').hidden=false")
        }
        if (site.fields?.steam) {
          expect((await preview()).error).toBe("stillSigningIn")
          await evaluate(
            tab,
            `document.body.innerHTML='<header id="global_actions"><button id="account_pulldown">Owner</button></header>'`,
          )
        }
        await original.call("Page.bringToFront")
        expect((await preview()).error).toBe("wrongTab")
        await tab.call("Page.bringToFront")
        const { frameTree } = (await tab.call("Page.getFrameTree")) as {
          frameTree: { frame: { loaderId: string } }
        }
        const reviewed = reviewStamp(frameTree.frame.loaderId, site.landing)
        const finish = (stamp: string) =>
          desktopTab("finish", session, id, site, {
            ...runtime,
            reviewed: stamp,
          })
        expect(await finish(reviewStamp("other-document", site.landing))).toBe(
          "notReady",
        )
        expect(
          await finish(
            reviewStamp(frameTree.frame.loaderId, site.landing + "?authuser=2"),
          ),
        ).toBe("notReady")
        if (host === "github.com") {
          for (const pending of [
            '<input name="otp">',
            '<input id="login_field" name="login">',
            '<input name="captcha">',
          ]) {
            await evaluate(
              tab,
              "document.body.insertAdjacentHTML('beforeend'," +
                JSON.stringify(pending) +
                ")",
            )
            expect(await finish(reviewed)).toBe("stillSigningIn")
            expect((await preview()).error).toBe("stillSigningIn")
            await evaluate(tab, "document.querySelector('input').remove()")
          }
          await evaluate(
            tab,
            "document.querySelector('button').style='position:absolute;top:2500px'",
          )
          expect(await finish(reviewed)).toBe("stillSigningIn")
          await evaluate(
            tab,
            "document.querySelector('button').removeAttribute('style')",
          )
        }
        if (site.fields?.steam) {
          for (const pending of [
            '<p role="alert">Sign-in request was denied.</p>',
            '<p role="alert">Your account is locked.</p>',
            '<p role="alert">You must recover your account.</p>',
            '<p role="alert">Too many login failures from your network.</p>',
            "<p>Check your Steam Mobile App!</p>",
            '<input autocomplete="one-time-code">',
          ]) {
            await evaluate(
              tab,
              "document.body.insertAdjacentHTML('beforeend'," +
                JSON.stringify(pending) +
                ")",
            )
            expect(await finish(reviewed)).toBe("stillSigningIn")
            expect((await preview()).error).toBe("stillSigningIn")
            await evaluate(tab, "document.body.lastElementChild.remove()")
          }
        }
        expect(await cmd("finish")).toBe("interrupted")
        const account = await preview()
        expect(account).toEqual({
          phase: "account",
          generation: reviewed,
          image: expect.stringMatching(/^\/9j/),
        })
        expect(readFileSync(file + ".hold", "utf8")).toBe(id)
        expect(await finish(reviewed)).toBe("completed")
        tab.close()
        expect(existsSync(file + ".hold")).toBe(false)
        expect(existsSync(file + ".login")).toBe(false)
        expect(existsSync(file + ".login-ended")).toBe(true)
        const task = async () =>
          (await pages()).find((t) => t.id === readActiveTabId(session))
        await until(async () => (await task())?.url === site.landing)
        const page = await openSocket((await task())!.webSocketDebuggerUrl)
        expect(await evaluate(page, "localStorage.getItem('fixture')")).toBe(
          "owner-session",
        )
        page.close()
        expect(await cmd("finish")).toBe("interrupted")
        expect(await cmd("open")).toBe("desktop")
        expect(await cmd("cancel")).toBe("cancelled")
        expect(existsSync(file + ".hold")).toBe(false)
        expect(
          await evaluate(original, "document.querySelector('input').value"),
        ).toBe("draft")
      }
      original.close()
    } finally {
      chrome.kill()
      await chrome.exited
      fixture.stop(true)
      if (before) process.env.HOME = before
      else delete process.env.HOME
      rmSync(home, { recursive: true, force: true })
    }
  },
  60000,
)

test("only the matching login can clear a crashed browser's marker without a CDP ticket", async () => {
  const home = mkdtempSync("/tmp/ob-dead-login-")
  const before = process.env.HOME
  const id = crypto.randomUUID()
  const epoch = crypto.randomUUID()
  const site = desktopSite("https://accounts.google.com")!
  const path = join(home, ".open-bot/vnc/ses_dead")
  mkdirSync(join(home, ".open-bot/vnc"), { recursive: true })
  process.env.HOME = home
  try {
    writeFileSync(path + ".hold", id)
    writeFileSync(
      path + ".login",
      JSON.stringify({ epoch, id, origin: site.origin, port: 9224 }),
    )
    const cancel = (expected: string) =>
      desktopTab("cancel", "ses_dead", id, site, {
        epoch: expected,
        port() {
          throw Error("dead PID")
        },
        recording: () => false,
        gone: (p) => p === 9224,
      })
    expect(await cancel(crypto.randomUUID())).toBe("interrupted")
    expect(existsSync(path + ".login")).toBe(true)
    expect(await cancel(epoch)).toBe("cancelled")
    expect(existsSync(path + ".hold")).toBe(false)
    expect(existsSync(path + ".login")).toBe(false)
  } finally {
    if (before) process.env.HOME = before
    else delete process.env.HOME
    rmSync(home, { recursive: true, force: true })
  }
})
