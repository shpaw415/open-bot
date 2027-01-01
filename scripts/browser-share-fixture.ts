// Only in verify-browser-receipts.ts --share's disposable, offline desktop.
// The known Chrome 159 geometry below is specific to this two-tab fixture.
import assert from "node:assert/strict"
import { unlinkSync, writeFileSync } from "node:fs"

const session = "receipt-fixture"
const origin = "http://127.0.0.1:4899"

if (process.argv[2] === "--serve") {
  const { tabStreams } = await import("./tab-stream" as string)
  const scope = {
    user: "owner",
    thread: session,
    plugin: "fixture",
    revision: "1",
    install: "1",
  }
  let lost = false
  Bun.serve({
    hostname: "127.0.0.1",
    port: 4899,
    async fetch(request) {
      const path = new URL(request.url).pathname
      if (path === "/api/tab-stream/publish") {
        assert.equal(request.headers.get("authorization"), "Bearer synthetic")
        const data = await request.json()
        if (data.op === "begin") lost = false
        return data.op === "begin"
          ? tabStreams.begin(scope, data, () => true)
          : tabStreams.publish(scope.user, data)
      }
      if (path === "/api/tab-stream/view") {
        const data = await request.json()
        const res = tabStreams.view(
          scope,
          "cookie",
          "fixture",
          data,
          () => true,
        )
        if (data.op === "pull" && res.status === 200 && !lost) {
          lost = true
          return new Response(null, { status: 503 })
        }
        return res
      }
      if (path === "/app") return new Response(Bun.file("/tmp/host.html"))
      for (const mode of ["classic", "desktop"])
        if (path === `/api/pages/_frame/fixture/${mode}`)
          return new Response(Bun.file(`/tmp/${mode}.html`))
      const page =
        path === "/source"
          ? `<title>Share test signal</title><button>Play signal</button>
          <script>document.querySelector("button").onclick = () => {
            const ac = new AudioContext(), tone = ac.createOscillator()
            tone.connect(ac.destination)
            tone.start()
            let blue = false
            setInterval(() => document.body.style.background = (blue = !blue) ? "#0a56ca" : "#169a54", 350)
          }</script>`
          : "<title>Other tab</title>"
      return new Response(
        `<style>button{width:450px;height:250px}</style>${page}`,
        {
          headers: { "content-type": "text/html" },
        },
      )
    },
  })
} else {
  function cli(tool: string, ...args: string[]) {
    const proc = Bun.spawnSync([tool, "--session", session, ...args], {
      timeout: 15000,
    })
    return {
      code: proc.exitCode,
      out: proc.stdout.toString(),
      err: proc.stderr.toString(),
    }
  }
  function ok(tool: string, ...args: string[]) {
    const { code, out, err } = cli(tool, ...args)
    assert.equal(code, 0, [tool, ...args, err, out].join(" "))
    return out
  }
  const chrome = (...args: string[]) => JSON.parse(ok("ob-chrome", ...args))
  const click = (...args: string[]) => ok("ob-vnc", ...args, "click", "1")
  const evaluate = (js: string) => chrome("eval", js).value
  const source = chrome("navigate", `${origin}/source`).navigation.targetId
  click("move", "200", "225")
  async function serveReceiver(audio: boolean) {
    const proc = Bun.spawn(
      ["bun", "/tmp/tab-receiver.ts", ...(audio ? ["--audio"] : [])],
      { stdout: "pipe" },
    )
    const line = await proc.stdout.getReader().read()
    const url = new TextDecoder().decode(line.value).trim()
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f-]+\/$/)
    return { proc, url }
  }
  const withAudio = await serveReceiver(true)
  const receiver = chrome("tab", "new", withAudio.url).navigation.targetId
  function startReceiver() {
    evaluate('document.querySelector("#start").focus()')
    ok("ob-vnc", "key", "Return")
  }
  const ids = [source, receiver]
  // Simulate a close/sweep holding the shared command lock. Admission of
  // a new pair must time out before any change, never race that cleanup.
  const concurrent = Bun.spawnSync(
    [
      "flock",
      "-s",
      `/run/open-bot/screens/.commands/${session}.lock`,
      "ob-chrome",
      "--session",
      session,
      "share",
      "protect",
      ...ids,
    ],
    { timeout: 8000 },
  )
  assert.equal(concurrent.exitCode, 1)
  assert.match(concurrent.stderr.toString(), /reserved/)
  assert.equal(chrome("share", "status").protected, false)
  assert.equal(chrome("share", "protect", ...ids).protected, true)
  for (const verb of [
    ["tab", "close"],
    ["tab", "rm"],
    ["tab", "remove"],
    ["closetab"],
  ]) {
    for (const id of ids) {
      const result = cli("ob-chrome", ...verb, id, "--last")
      assert.equal(result.code, 1)
      assert.equal(JSON.parse(result.out).code, "share_protected")
    }
  }
  assert.equal(JSON.parse(ok("ob-tab-sweep")).kept, 2)

  async function chooseAndCheck(audio = true) {
    chrome("tab", "switch", receiver)
    assert.equal(evaluate("share.state"), "idle")
    startReceiver()
    await Bun.sleep(600)
    assert.equal(evaluate("window.problem || share.state"), "choosing")
    assert.equal(cli("ob-vnc", "move", "768", "228", "click", "1").code, 3)
    click("--dialog", "move", "768", "228")
    await Bun.sleep(500)
    click("--dialog", "move", "1201", audio ? "651" : "579")
    await Bun.sleep(1200)
    assert.equal(
      evaluate("window.problem || share.state"),
      "live",
      `picker audio=${audio}`,
    )
    assert.equal(chrome("tab", "list").tabs.find((t) => t.active).id, receiver)
    // The agent target remains selected even if Chrome fronts the source.
    chrome("tab", "switch", receiver)
    assert.equal(evaluate("document.hasFocus()"), true)
    const signal = evaluate("share.check()")
    assert.equal(signal.verified, true, JSON.stringify(signal))
    assert.equal(signal.visible && signal.changing, true)
    assert.equal(signal.audioRequested, audio)
    if (audio) assert.equal(signal.sound, true)
    assert.equal(
      evaluate(`share.start({audio:${audio}}).then(s => s === share.stream)`),
      true,
    )
    return signal
  }

  const first = await chooseAndCheck()
  // A local viewer can leave and reattach without another picker.
  for (let i = 0; i < 2; i++)
    assert.equal(
      evaluate(`(async () => {
      const viewer = document.createElement("video")
      viewer.muted = true
      viewer.srcObject = share.stream
      await viewer.play()
      const received = viewer.videoWidth > 0 && viewer.videoHeight > 0
      viewer.srcObject = null
      return received
    })()`),
      true,
    )
  // A previously valid signal cannot make a silent check pass.
  evaluate("share.stream.getAudioTracks()[0].enabled = false")
  await Bun.sleep(500)
  const quiet = evaluate("share.check()")
  assert.equal(quiet.verified, false)
  assert.equal(quiet.sound, false)
  evaluate("share.stream.getAudioTracks()[0].enabled = true")
  const scratch = chrome("tab", "new", "about:blank").navigation.targetId
  chrome("tab", "close", scratch)
  assert.deepEqual(chrome("share", "status"), {
    protected: true,
    sourceId: source,
    receiverId: receiver,
    sourcePresent: true,
    receiverPresent: true,
  })
  chrome("tab", "switch", receiver)
  assert.equal(evaluate("share.check()").verified, true)
  // Simulate a known local receiver restart, keeping both targets intact.
  chrome("reload")
  const recovered = await chooseAndCheck()
  const env = {
    ...process.env,
    OPEN_BOT_CONTROL_URL: origin,
    OPEN_BOT_LLM_TOKEN: "synthetic",
  }
  // The receiver is live but the protected source is deliberately wrong.
  const wrong = chrome("tab", "new", `${origin}/other`).navigation.targetId
  chrome("share", "release", ...ids)
  chrome("share", "protect", wrong, receiver)
  const mismatch = Bun.spawnSync(
    [
      "ob-chrome",
      "--session",
      session,
      "share",
      "publish",
      wrong,
      receiver,
      "fixture",
      "--audio",
    ],
    { env, timeout: 8000 },
  )
  assert.equal(mismatch.exitCode, 1)
  chrome("share", "release", wrong, receiver)
  chrome("share", "protect", ...ids)
  chrome("tab", "close", wrong)
  async function pluginViewer(audio: boolean) {
    const publish = Bun.spawn(
      [
        "ob-chrome",
        "--session",
        session,
        "share",
        "publish",
        ...ids,
        "fixture",
        ...(audio ? ["--audio"] : []),
      ],
      {
        env,
        stdout: "pipe",
        stderr: "pipe",
      },
    )
    await Bun.sleep(1800)
    if (publish.exitCode !== null)
      throw Error(`publish failed ${await new Response(publish.stderr).text()}`)
    const app = chrome("tab", "new", `${origin}/app${audio ? "" : "?desktop"}`)
      .navigation.targetId
    async function waitFor(expected: string) {
      let actual: unknown
      for (let i = 0; i < 46; ++i) {
        actual = evaluate("window.statusText")
        if (actual === expected) return
        await Bun.sleep(225)
      }
      throw Error(
        "Expected " +
          expected +
          ", got " +
          actual +
          " closed=" +
          evaluate("window.closedViewer") +
          " publisher=" +
          publish.exitCode +
          " audio=" +
          audio,
      )
    }
    chrome("tab", "switch", app)
    await waitFor("false/true/true")
    if (audio) {
      click("move", "225", "215")
      await waitFor("true/true/true")
      evaluate("stopViewer()")
    } else {
      // A source navigation is terminal, even with autoReconnect enabled.
      chrome("tab", "switch", source)
      chrome("navigate", `${origin}/other`)
      chrome("tab", "switch", app)
    }
    await waitFor("ended")
    await Promise.race([publish.exited, Bun.sleep(3000)])
    assert.notEqual(publish.exitCode, null)
    chrome("tab", "close", app)
    chrome("tab", "switch", receiver)
    assert.equal(evaluate("share.state"), "stopped")
  }
  await pluginViewer(true)
  const noAudio = await serveReceiver(false)
  chrome("navigate", noAudio.url)
  withAudio.proc.kill()
  await chooseAndCheck(false)
  await pluginViewer(false)
  assert.equal(evaluate("share.check()").verified, false)
  assert.equal(
    evaluate("share.start().then(() => false, () => share.state)"),
    "stopped",
  )
  chrome("reload")
  startReceiver()
  await Bun.sleep(600)
  assert.equal(evaluate("share.state"), "choosing")
  ok("ob-vnc", "--dialog", "key", "Escape")
  await Bun.sleep(250)
  assert.equal(evaluate("share.state"), "failed")
  assert.equal(evaluate("share.stream"), null)
  assert.equal(
    evaluate("share.start().then(() => false, () => share.state)"),
    "failed",
  )
  for (const suffix of ["hold", "login"]) {
    const path = `/home/agent/.open-bot/vnc/${session}.${suffix}`
    writeFileSync(path, "")
    assert.equal(cli("ob-chrome", "share", "release", ...ids).code, 1)
    assert.equal(cli("ob-vnc", "--dialog", "key", "Escape").code, 1)
    unlinkSync(path)
  }
  assert.equal(chrome("share", "release", ...ids).released, true)
  chrome("tab", "close", receiver)
  noAudio.proc.kill()
  assert.equal(chrome("tab", "list").tabs[0].id, source)
  console.log(
    JSON.stringify({
      first,
      recovered,
      pluginViewers: ["Classic audio", "Desktop video"],
      cleanup: "passed",
      holds: "passed",
    }),
  )
}
