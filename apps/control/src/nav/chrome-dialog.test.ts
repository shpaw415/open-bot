import { expect, test } from "bun:test"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { CdpProtocolError } from "./cdp"
import { dialogCmd } from "./chrome"
import {
  type DialogAnswerRequest,
  type DialogAnswerResult,
  readDialogAnswerResult,
  serveDialogAnswer,
  writeDialogAnswer,
  writeDialogAnswerResult,
} from "./devtools"

// `ob-chrome dialog stay|leave` against a fake CDP endpoint and a fake
// recorder (#282). Chrome only honors `Page.handleJavaScriptDialog` from the
// session whose Page domain was enabled when the dialog opened (the
// recorder's), so the verb must hand the answer over, open no socket while
// the dialog is open, and confirm through the record going closed.

type DialogType = "alert" | "confirm" | "prompt" | "beforeunload"
type Mode = "close" | "keep-open" | "navigate" | "reject" | "ignore"

const EPOCH = "epoch-1"
const SESSION = "s1"

function record(
  home: string,
  state: "open" | "closed" | "unknown",
  type: DialogType,
  sequence = 1,
) {
  const dir = join(home, ".open-bot/devtools", SESSION)
  mkdirSync(dir, { recursive: true })
  // A live "recorder" pid: ensureRecorder must not spawn the real one, and
  // readDialogRecord trusts only a record whose observer is alive.
  writeFileSync(join(dir, "recorder.pid"), String(process.pid))
  writeFileSync(
    join(dir, "dialog-T1.json"),
    JSON.stringify({
      targetId: "T1",
      browserEpoch: EPOCH,
      version: 1,
      observerId: "fake-recorder",
      observerPid: process.pid,
      state,
      observedAt: Date.now(),
      sequence,
      dialog: { type, hasBrowserHandler: true, observedAt: Date.now() },
    }),
  )
}

type Frame = { id: string; loaderId: string; url: string }
type Fake = {
  port: number
  // Methods the CLI itself sent on its own socket.
  calls: string[]
  // Record state when the CLI's first socket message arrived.
  recordAtFirstCall: string | null
  // Answers the fake recorder was handed, in order.
  answers: DialogAnswerRequest[]
  dir: string
  stop: () => void
}

// The fake recorder plays the enabled session: it polls the request file the
// way the real loop does and answers on its own (simulated) session.
async function fakeRecorder(
  dir: string,
  mode: Mode,
  answerFile: string,
  view: { answers: DialogAnswerRequest[] },
) {
  let running = true
  const done = (async () => {
    while (running) {
      // "ignore" is a recorder that never reaches its request file (busy,
      // detached, or blocked): the loop runs, the request is never taken.
      if (mode === "ignore") {
        await Bun.sleep(20)
        continue
      }
      let request: DialogAnswerRequest | null = null
      try {
        request = JSON.parse(
          readFileSync(answerFile, "utf8"),
        ) as DialogAnswerRequest
      } catch {}
      if (request) {
        view.answers.push(request)
        try {
          unlinkSync(answerFile)
        } catch {}
        let result: DialogAnswerResult = {
          nonce: request.nonce,
          state: "sent",
        }
        if (mode === "reject")
          result = {
            nonce: request.nonce,
            state: "not_sent",
            error: "No dialog is showing",
          }
        if (mode === "close" || mode === "navigate")
          record(homeOf(dir), "closed", "beforeunload", request.sequence)
        writeDialogAnswerResult(dir, result)
        if (mode === "navigate") navigated = true
      }
      await Bun.sleep(20)
    }
  })()
  return {
    stop: () => {
      running = false
      return done
    },
  }
}

let navigated = false
function homeOf(dir: string) {
  // <home>/.open-bot/devtools/<session> -> <home>
  return join(dir, "..", "..", "..")
}

async function fakeCdp(dir: string, mode: Mode): Promise<Fake> {
  const frame: Frame = {
    id: "main",
    loaderId: "L1",
    url: "https://fixture.test/draft?opaque=SYNTHETIC#frag",
  }
  const calls: string[] = []
  const view = { answers: [] as DialogAnswerRequest[] }
  const state = { recordAtFirstCall: null as string | null }
  const server = Bun.serve({
    port: 0,
    fetch(req, server) {
      const path = new URL(req.url).pathname
      if (path === "/ws" && server.upgrade(req)) return
      if (path === "/json/version")
        return Response.json({
          webSocketDebuggerUrl: `ws://127.0.0.1:${server.port}/devtools/browser/${EPOCH}`,
        })
      if (path === "/json/list")
        return Response.json([
          {
            type: "page",
            id: "T1",
            url: frame.url,
            title: "Draft",
            webSocketDebuggerUrl: `ws://127.0.0.1:${server.port}/ws`,
          },
        ])
      return new Response("not found", { status: 404 })
    },
    websocket: {
      open() {},
      close() {},
      message(ws, message) {
        const call = JSON.parse(String(message)) as {
          id: number
          method: string
          params?: Record<string, unknown>
        }
        if (calls.length === 0) state.recordAtFirstCall = recordState(dir)
        calls.push(call.method)
        let result: unknown = {}
        if (call.method === "Page.getFrameTree")
          result = { frameTree: { frame } }
        if (call.method === "Page.enable" && navigated) {
          navigated = false
          frame.loaderId = "L2"
          frame.url = "https://fixture.test/draft"
          ws.send(
            JSON.stringify({
              method: "Page.frameNavigated",
              params: { frame, type: "Navigation" },
            }),
          )
        }
        if (call.method === "Runtime.evaluate")
          result = {
            result: {
              value: {
                observation: {
                  url: frame.url,
                  title: "Draft",
                  readyState: "complete",
                  hasRoot: true,
                  hasBody: true,
                  contentType: "text/html",
                },
                value: {
                  url: frame.url,
                  title: "Draft",
                  heading: "",
                  text: "draft text",
                },
              },
            },
          }
        ws.send(JSON.stringify({ id: call.id, result }))
      },
    },
  })
  const recorder = await fakeRecorder(
    dir,
    mode,
    join(dir, "dialog-answer.json"),
    view,
  )
  return {
    port: Number(server.port),
    calls,
    get recordAtFirstCall() {
      return state.recordAtFirstCall
    },
    answers: view.answers,
    dir,
    stop: async () => {
      await recorder.stop()
      server.stop(true)
    },
  }
}

function recordState(dir: string) {
  try {
    return (
      (
        JSON.parse(readFileSync(join(dir, "dialog-T1.json"), "utf8")) as {
          state?: string
        }
      ).state ?? null
    )
  } catch {
    return null
  }
}

async function run(
  mode: Mode,
  dialog: { state: "open" | "closed" | "unknown"; type: DialogType } | null,
  action: "stay" | "leave",
  text?: string,
  options: { marker?: Frame } = {},
) {
  const previous = process.env.HOME
  const home = mkdtempSync(join(tmpdir(), "ob-chrome-dialog-"))
  process.env.HOME = home
  const dir = join(home, ".open-bot/devtools", SESSION)
  navigated = false
  if (dialog) record(home, dialog.state, dialog.type)
  if (options.marker) {
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(dir, "document.json"),
      JSON.stringify({
        version: 1,
        targetId: "T1",
        frameId: "main",
        loaderId: options.marker.loaderId,
        url: options.marker.url,
        startedAt: Date.now(),
        source: "navigation",
      }),
    )
  }
  const fake = await fakeCdp(dir, mode)
  try {
    return {
      fake,
      result: await dialogCmd(Number(fake.port), SESSION, {
        action,
        ...(text !== undefined ? { text } : {}),
      }),
    }
  } finally {
    await fake.stop()
    process.env.HOME = previous
    rmSync(home, { recursive: true, force: true })
  }
}

const beforeunload = { state: "open" as const, type: "beforeunload" as const }
const marker = { id: "main", loaderId: "L1", url: "https://fixture.test/draft" }

test("stay hands the answer to the recorder and confirms through the record", async () => {
  const { fake, result } = await run("close", beforeunload, "stay", undefined, {
    marker,
  })
  expect(result.exitCode).toBe(0)
  expect(fake.answers).toHaveLength(1)
  expect(fake.answers[0]).toMatchObject({
    targetId: "T1",
    browserEpoch: EPOCH,
    sequence: 1,
    accept: false,
  })
  expect(fake.answers[0]?.promptText).toBeUndefined()
  expect(fake.answers[0]?.expiresAt).toBeGreaterThan(Date.now())
  // The CLI never answers on a socket of its own: its first message is the
  // Page.enable of the post-close observation, sent only after the recorder
  // reported the dialog closed.
  expect(fake.calls).not.toContain("Page.handleJavaScriptDialog")
  expect(fake.calls[0]).toBe("Page.enable")
  expect(fake.recordAtFirstCall).toBe("closed")
  expect(result.receipt).toMatchObject({
    url: "https://fixture.test/draft",
    title: "Draft",
    action: "stay",
    state: "closed",
    dialog: { type: "beforeunload", hasBrowserHandler: true },
    navigation: {
      outcome: "ready",
      dispatch: "acknowledged",
      targetId: "T1",
      browserEpoch: EPOCH,
      loaderId: "L1",
      documentChanged: false,
      nextAction: "none",
    },
  })
  expect(JSON.stringify(result.receipt)).not.toContain("SYNTHETIC")
  expect((result.receipt as Record<string, unknown>).refused).toBeUndefined()
})

test("leave on beforeunload reports the released navigation as a changed document", async () => {
  const { fake, result } = await run(
    "navigate",
    beforeunload,
    "leave",
    undefined,
    { marker },
  )
  expect(fake.answers).toEqual([
    {
      targetId: "T1",
      browserEpoch: EPOCH,
      observerId: "fake-recorder",
      nonce: expect.any(String),
      sequence: 1,
      accept: true,
      expiresAt: expect.any(Number),
    },
  ])
  expect(result.exitCode).toBe(0)
  expect(result.receipt.navigation).toMatchObject({
    outcome: "ready",
    dispatch: "acknowledged",
    loaderId: "L2",
    documentChanged: true,
  })
  expect(result.receipt.url).toBe("https://fixture.test/draft")
})

test("a prompt answer travels as promptText and is never printed", async () => {
  const { fake, result } = await run(
    "close",
    { state: "open", type: "prompt" },
    "leave",
    "SYNTHETIC-ANSWER-SECRET",
  )
  expect(fake.answers).toHaveLength(1)
  expect(fake.answers[0]).toMatchObject({
    accept: true,
    promptText: "SYNTHETIC-ANSWER-SECRET",
  })
  expect(result.exitCode).toBe(0)
  expect(result.receipt.dialog?.type).toBe("prompt")
  expect(result.receipt.navigation?.documentChanged).toBeUndefined()
  expect(JSON.stringify(result.receipt)).not.toContain(
    "SYNTHETIC-ANSWER-SECRET",
  )
})

test("a prompt without --text, an alert with stay, and an unknown type with leave are refusals that send nothing", async () => {
  const prompt = await run("close", { state: "open", type: "prompt" }, "leave")
  expect(prompt.result.exitCode).toBe(1)
  expect(prompt.result.receipt).toMatchObject({
    state: "open",
    refused: true,
    code: "prompt_text_required",
    dialog: { type: "prompt", hasBrowserHandler: true },
    navigation: { dispatch: "not_sent", outcome: "unknown" },
  })
  expect(prompt.fake.answers).toEqual([])
  expect(prompt.fake.calls).toEqual([])
  const alert = await run("close", { state: "open", type: "alert" }, "stay")
  expect(alert.result.exitCode).toBe(1)
  expect(alert.result.receipt.code).toBe("alert_only_leave")
  expect(alert.fake.answers).toEqual([])
  const unknown = await run(
    "close",
    { state: "open", type: "unknown" as DialogType },
    "leave",
    "x",
  )
  expect(unknown.result.exitCode).toBe(1)
  expect(unknown.result.receipt.code).toBe("dialog_type_unknown")
  expect(unknown.fake.answers).toEqual([])
})

test("no known dialog is an idempotent refusal", async () => {
  for (const dialog of [
    { state: "closed" as const, type: "confirm" as const },
    { state: "unknown" as const, type: "confirm" as const },
    null,
  ]) {
    const { fake, result } = await run("close", dialog, "stay")
    expect(result.exitCode).toBe(1)
    expect(result.receipt).toMatchObject({
      code: "no_dialog",
      refused: true,
      dialog: null,
      navigation: { dispatch: "not_sent" },
    })
    expect(result.receipt.state).toBe(dialog?.state ?? "unknown")
    expect(fake.answers).toEqual([])
    expect(fake.calls).toEqual([])
  }
})

test("an answer the recorder does not confirm is exit 2 and is never re-requested", async () => {
  const { fake, result } = await run(
    "keep-open",
    { state: "open", type: "confirm" },
    "leave",
  )
  expect(result.exitCode).toBe(2)
  expect(result.receipt).toMatchObject({
    state: "open",
    code: "dialog_still_open",
    navigation: { dispatch: "acknowledged", outcome: "unknown" },
  })
  expect(fake.answers).toEqual([expect.objectContaining({ accept: true })])
  // Nothing was enabled while the dialog was still recorded open.
  expect(fake.calls).toEqual([])
})

test("a recorder that never takes the answer leaves an unknown outcome and a withdrawn request", async () => {
  const { fake, result } = await run(
    "ignore",
    { state: "open", type: "confirm" },
    "stay",
  )
  expect(result.exitCode).toBe(2)
  expect(result.receipt).toMatchObject({
    state: "open",
    code: "dialog_still_open",
    navigation: { dispatch: "unknown", outcome: "unknown" },
  })
  expect(String(result.receipt.detail)).toContain("did not take the answer")
  expect(String(result.receipt.note)).toContain("was withdrawn")
  expect(String(result.receipt.note)).not.toContain("handed over")
  // The request is withdrawn so a late recorder pass cannot answer a later
  // dialog with it.
  expect(existsSync(join(fake.dir, "dialog-answer.json"))).toBe(false)
  expect(fake.calls).toEqual([])
}, 15_000)

test("an answer is handed to the recorder once, even when the verb runs again", async () => {
  // `withHeal` re-runs the verb on an unreachable screen: the second run
  // must not hand the same dialog a second answer.
  const previous = process.env.HOME
  const home = mkdtempSync(join(tmpdir(), "ob-chrome-dialog-"))
  process.env.HOME = home
  navigated = false
  record(home, "open", "confirm")
  const fake = await fakeCdp(
    join(home, ".open-bot/devtools", SESSION),
    "keep-open",
  )
  try {
    const attempt = { handed: false }
    const first = await dialogCmd(
      Number(fake.port),
      SESSION,
      {
        action: "leave",
      },
      attempt,
    )
    expect(first.exitCode).toBe(2)
    expect(first.receipt).toMatchObject({
      code: "dialog_still_open",
      navigation: { dispatch: "acknowledged" },
    })
    const again = await dialogCmd(
      Number(fake.port),
      SESSION,
      {
        action: "leave",
      },
      attempt,
    )
    expect(again.exitCode).toBe(2)
    expect(again.receipt).toMatchObject({
      code: "already_answered",
      navigation: { dispatch: "unknown" },
    })
    expect(fake.answers).toHaveLength(1)
    // The guard is one invocation's: a fresh invocation is judged afresh.
    const fresh = await dialogCmd(Number(fake.port), SESSION, {
      action: "leave",
    })
    expect(fresh.receipt).toMatchObject({
      code: "dialog_still_open",
      navigation: { dispatch: "acknowledged" },
    })
    expect(fake.answers).toHaveLength(2)
  } finally {
    await fake.stop()
    process.env.HOME = previous
    rmSync(home, { recursive: true, force: true })
  }
}, 15_000)

test("a browser rejection is a definite not-applied answer, not an unknown", async () => {
  const { fake, result } = await run(
    "reject",
    { state: "open", type: "confirm" },
    "stay",
  )
  expect(result.exitCode).toBe(1)
  expect(result.receipt).toMatchObject({
    state: "open",
    refused: true,
    code: "answer_rejected",
    navigation: { dispatch: "not_sent" },
  })
  expect(fake.answers).toEqual([expect.objectContaining({ accept: false })])
  expect(String(result.receipt.detail)).toContain("No dialog is showing")
  expect(fake.calls).toEqual([])
})

// The recorder side of the handshake, against a fake enabled session.

test("the recorder answers only the exact dialog the request names", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-chrome-answer-"))
  const previous = process.env.HOME
  process.env.HOME = home
  const dir = join(home, ".open-bot/devtools", SESSION)
  const sent: Record<string, unknown>[] = []
  let reply: "ok" | "reject" | "timeout" = "ok"
  const socket = {
    async call(method: string, params?: Record<string, unknown>) {
      sent.push({ method, ...(params ?? {}) })
      if (reply === "reject")
        throw new CdpProtocolError("No dialog is showing", -32000)
      if (reply === "timeout")
        throw new Error("cdp call timed out: Page.handleJavaScriptDialog")
      return {}
    },
    close() {},
  }
  const open = {
    targetId: "T1",
    browserEpoch: EPOCH,
    version: 1 as const,
    observerId: "r",
    observerPid: process.pid,
    state: "open" as const,
    observedAt: 1,
    sequence: 4,
    dialog: { type: "prompt" as const, hasBrowserHandler: true, observedAt: 1 },
  }
  const request = (
    overrides: Partial<DialogAnswerRequest> = {},
  ): DialogAnswerRequest => ({
    targetId: "T1",
    browserEpoch: EPOCH,
    observerId: "r",
    nonce: "n",
    sequence: 4,
    accept: true,
    promptText: "x",
    expiresAt: Date.now() + 5000,
    ...overrides,
  })
  try {
    writeDialogAnswer(dir, request())
    await serveDialogAnswer(socket, dir, open)
    expect(sent).toEqual([
      { method: "Page.handleJavaScriptDialog", accept: true, promptText: "x" },
    ])
    expect(readDialogAnswerResult(dir, "n")).toEqual({
      nonce: "n",
      state: "sent",
    })
    // No request: nothing is sent.
    sent.length = 0
    await serveDialogAnswer(socket, dir, open)
    expect(sent).toEqual([])
    // Another dialog (sequence moved), another tab, another browser epoch,
    // another recorder generation (its sequence numbers name other dialogs),
    // an expired request, or a closed record: refused, nothing sent.
    for (const bad of [
      request({ sequence: 3 }),
      request({ targetId: "T2" }),
      request({ browserEpoch: "other" }),
      request({ observerId: "restarted-recorder" }),
      request({ expiresAt: Date.now() - 1 }),
    ]) {
      writeDialogAnswer(dir, bad)
      await serveDialogAnswer(socket, dir, open)
      expect(readDialogAnswerResult(dir, "n")).toMatchObject({
        state: "not_sent",
      })
    }
    writeDialogAnswer(dir, request())
    await serveDialogAnswer(socket, dir, { ...open, state: "closed" })
    expect(readDialogAnswerResult(dir, "n")).toMatchObject({
      state: "not_sent",
    })
    writeDialogAnswer(dir, request())
    await serveDialogAnswer(socket, dir, null)
    expect(readDialogAnswerResult(dir, "n")).toMatchObject({
      state: "not_sent",
    })
    expect(sent).toEqual([])
    // A malformed request is dropped without touching the session.
    writeFileSync(join(dir, "dialog-answer.json"), "{not json")
    await serveDialogAnswer(socket, dir, open)
    expect(existsSync(join(dir, "dialog-answer.json"))).toBe(true)
    // The browser's own refusal is definite; a timeout is not.
    writeDialogAnswer(dir, request())
    reply = "reject"
    await serveDialogAnswer(socket, dir, open)
    expect(readDialogAnswerResult(dir, "n")).toMatchObject({
      state: "not_sent",
      error: "No dialog is showing",
    })
    writeDialogAnswer(dir, request())
    reply = "timeout"
    await serveDialogAnswer(socket, dir, open)
    expect(readDialogAnswerResult(dir, "n")).toMatchObject({ state: "unknown" })
    expect(existsSync(join(dir, "dialog-answer.json"))).toBe(false)
  } finally {
    process.env.HOME = previous
    rmSync(home, { recursive: true, force: true })
  }
})
