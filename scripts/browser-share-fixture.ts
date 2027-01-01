// Only in verify-browser-receipts.ts --share's disposable, offline desktop.
// The known Chrome 159 geometry below is specific to this two-tab fixture.
import assert from "node:assert/strict"
import { unlinkSync, writeFileSync } from "node:fs"

const session = "receipt-fixture"
const origin = "http://127.0.0.1:4899"

if (process.argv[2] === "--serve") {
  Bun.serve({
    hostname: "127.0.0.1",
    port: 4899,
    fetch(request) {
      const path = new URL(request.url).pathname
      if (path === "/tab-share.js")
        return new Response(Bun.file("/tmp/tab-share.js"))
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
          : `<title>Private receiver</title><button>Start</button>
          <script type=module>
            import {createTabShare} from "./tab-share.js"
            window.share = createTabShare()
            window.attachViewer = async () => {
              const viewer = document.createElement("video")
              viewer.muted = true
              viewer.srcObject = share.stream
              await viewer.play()
              const received = viewer.videoWidth > 0 && viewer.videoHeight > 0
              viewer.srcObject = null
              return received
            }
            document.querySelector("button").onclick = () =>
              share.start({audio: true}).catch(e => window.problem = e.name + " " + e.message)
          </script>`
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
  const receiver = chrome("tab", "new", `${origin}/receiver`).navigation
    .targetId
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

  async function chooseAndCheck() {
    chrome("tab", "switch", receiver)
    assert.equal(evaluate("share.state"), "idle")
    click("move", "205", "230")
    await Bun.sleep(600)
    assert.equal(evaluate("window.problem || share.state"), "choosing")
    assert.equal(cli("ob-vnc", "move", "768", "228", "click", "1").code, 3)
    click("--dialog", "move", "768", "228")
    await Bun.sleep(500)
    click("--dialog", "move", "1171", "651")
    await Bun.sleep(1200)
    assert.equal(evaluate("window.problem || share.state"), "live")
    assert.equal(chrome("tab", "list").tabs.find((t) => t.active).id, receiver)
    // The agent target remains selected even if Chrome fronts the source.
    chrome("tab", "switch", receiver)
    assert.equal(evaluate("document.hasFocus()"), true)
    const signal = evaluate("share.check()")
    assert.equal(signal.verified, true, JSON.stringify(signal))
    assert.equal(signal.sound && signal.visible && signal.changing, true)
    assert.equal(
      evaluate("share.start({audio:true}).then(s => s === share.stream)"),
      true,
    )
    return signal
  }

  const first = await chooseAndCheck()
  // A local viewer can leave and reattach without another picker.
  assert.equal(evaluate("attachViewer()"), true)
  assert.equal(evaluate("attachViewer()"), true)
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
  assert.equal(evaluate("share.stop(); share.state"), "stopped")
  assert.equal(evaluate("share.check()").verified, false)
  assert.equal(
    evaluate("share.start().then(() => false, () => share.state)"),
    "stopped",
  )
  chrome("reload")
  click("move", "205", "230")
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
  assert.equal(chrome("tab", "list").tabs[0].id, source)
  console.log(
    JSON.stringify({ first, recovered, cleanup: "passed", holds: "passed" }),
  )
}
