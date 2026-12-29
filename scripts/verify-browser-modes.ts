// Disposable Linux/systemd Docker check. No production DB, profiles or network.
// Measures the desktop pair and every draft container in a fresh parent slice.
import { strict as assert } from "node:assert"
import { readFileSync } from "node:fs"
import {
  bloodAvailability,
  bloodJob,
  startBlood,
  stopBlood,
} from "../apps/control/src/blood"
import {
  ensureThreadScreen,
  provisionScreenPrompt,
  type ScreenRuntime,
  screenProvisionState,
} from "../apps/control/src/screens"
import { openDatabase } from "../packages/db/src"

const rounds = Number(process.env.BROWSER_ROUNDS || 1)
assert(Number.isInteger(rounds) && rounds >= 1 && rounds <= 100)
const image = process.env.OB_BROWSER_FIXTURE_IMAGE || "open-bot-opencode:local"
const db = openDatabase(":memory:")
process.env.OPEN_BOT_BLOOD = "1"
await startBlood(db)
assert.equal(bloodAvailability(), "ready")
const site = "examples/sites/field-notes/public/"
const html = readFileSync(site + "index.html", "utf8").replace(
  /<link[^>]*>/,
  "<style>" + readFileSync(site + "notes.css", "utf8") + "</style>",
)
async function docker(...args: string[]) {
  const p = Bun.spawn(["docker", ...args], { stdout: "pipe", stderr: "pipe" })
  const [code, out, err] = await Promise.all([
    p.exited,
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
  ])
  if (code) throw Error(args[0] + " " + err.slice(0, 200))
  return out.trim()
}
async function run(mode: "eager" | "lazy" | "draft") {
  const user = "obtest" + crypto.randomUUID().replaceAll("-", "")
  const slice = user + ".slice"
  const oc = user + "oc",
    pc = user + "pc",
    volume = user + "x11"
  const counters = { allocations: 0, vnc: 0, drafts: 0 }
  let verifiedAt = 0
  const session = "ses_test"
  const exec = (...args: string[]) => docker("exec", oc, ...args)
  const agent = (...args: string[]) =>
    docker("exec", "-u", "agent", oc, ...args)
  const memory = (key: string) =>
    Number(readFileSync("/sys/fs/cgroup/" + slice + "/memory." + key, "utf8"))
  db.createUser({
    id: user,
    email: user + "@example.org",
    passwordHash: "unused",
    createdAt: 1,
    role: "user",
    disabled: false,
    mustChangePassword: false,
    marketplaceApiKey: null,
  })
  const runtime: ScreenRuntime = {
    async run(_, role, script, args) {
      if (script.endsWith("screen-up.sh")) counters.allocations++
      if (script.endsWith("vnc-up.sh")) counters.vnc++
      return docker("exec", role === "opencode" ? oc : pc, script, ...args)
    },
    async ready() {
      await Promise.all([
        exec(
          "curl",
          "--retry",
          "10",
          "--retry-connrefused",
          "--retry-delay",
          "1",
          "-fsS",
          "http://127.0.0.1:9224/json/version",
        ),
        docker(
          "exec",
          pc,
          "bash",
          "-c",
          "for i in {1..50}; do if read -rt2 banner </dev/tcp/127.0.0.1/5902 && [[ $banner == RFB* ]]; then exit 0; fi; sleep .1; done; exit 1",
        ),
      ])
      if (!verifiedAt) verifiedAt = Date.now()
    },
    async held() {
      return false
    },
    async persist() {},
    async stop() {},
    async busy() {
      return []
    },
  }
  try {
    const opts = [
      "--network",
      "none",
      "--cgroup-parent",
      slice,
      "-v",
      volume + ":/tmp/.X11-unix",
      "--entrypoint",
      "sleep",
    ]
    await docker(
      "run",
      "-d",
      "--name",
      oc,
      ...opts,
      "--cap-add",
      "SYS_ADMIN",
      "--security-opt",
      "apparmor=unconfined",
      "--memory",
      "2g",
      image,
      "600",
    )
    await docker(
      "run",
      "-d",
      "--name",
      pc,
      ...opts,
      "open-bot-computer:local",
      "600",
    )
    await exec(
      "mkdir",
      "-p",
      "/run/open-bot/screens/.commands",
      "/home/agent/.config/chromium",
      "/home/agent/.config/chromium-threads",
      "/home/agent/.open-bot",
    )
    await exec("chown", "-R", "agent:agent", "/home/agent")
    assert.equal(await agent("/opt/open-bot/browser-v1"), "v1")
    const base = memory("current")
    const start = Date.now()
    const modes = async () => {
      if (mode !== "eager")
        assert.equal(await agent("/opt/open-bot/browser-v1"), "v1")
      return {
        screens: mode === "eager" ? "eager" : "lazy",
        blood: mode === "draft" ? "ready" : "disabled",
      }
    }
    const prompt = () =>
      provisionScreenPrompt(db, user, session, 30000, runtime, undefined, {
        modes,
        checkHold: async () => "free",
      })
    await prompt()
    const promptMs = Date.now() - start
    const promptBytes = Math.max(0, memory("current") - base)
    if (mode !== "eager") {
      assert.equal(counters.allocations, 0)
      assert.equal(screenProvisionState(user, session).state, "unallocated")
      assert.equal(
        await exec("sh", "-c", "pgrep -x 'chrome|Xvfb|openbox' || true"),
        "",
      )
    }
    if (mode === "draft") {
      for (const width of [390, 1280]) {
        const r = await bloodJob(
          user,
          {
            html,
            operation: "screenshot",
            width,
            height: 800,
            sessionId: session,
          },
          new AbortController().signal,
          async () => true,
          slice,
        )
        assert.equal(r.status, "ok")
        counters.drafts++
      }
      assert.equal(await exec("/opt/open-bot/screen-list.sh"), "")
      assert.equal(counters.vnc, 0)
    }
    if (mode !== "eager") {
      for (const verb of ["tabs", "closetab", "viewport"])
        await assert.rejects(agent("ob-chrome", "--session", session, verb), /Screen changed/)
      assert.equal(await exec("/opt/open-bot/screen-list.sh"), "")
    }
    const beforeChrome = memory("peak") - base
    // Mirror control's ready response over loopback only after the real allocator
    // has verified both transports. The fixture has no access to the Docker socket.
    if (mode !== "eager")
      await docker(
        "exec",
        "-d",
        "-u",
        "agent",
        oc,
        "bun",
        "-e",
        `
      Bun.serve({hostname:"127.0.0.1",port:8787,async fetch(req){
        if(req.method!=="POST" || new URL(req.url).pathname!=="/api/threads/ses_test/screen") return new Response("",{status:400})
        await Bun.write("/tmp/requested","1")
        for(let i=0;i<500;i++){
          if(await Bun.file("/tmp/verified").exists()) return Response.json({sessionId:"ses_test",state:"ready"})
          await Bun.sleep(20)
        }
        return Response.json({state:"failed"})
      }})
      await Bun.write("/tmp/listening","1")`,
      )
    if (mode !== "eager")
      await exec(
        "timeout",
        "5",
        "sh",
        "-c",
        "until test -f /tmp/listening; do sleep .03; done",
      )
    let dispatch = Date.now()
    if (mode !== "eager") {
      const cli = agent(
        "env",
        "OPEN_BOT_LLM_TOKEN=test",
        "OPEN_BOT_CONTROL_URL=http://127.0.0.1:8787",
        "ob-chrome",
        "--session",
        session,
        "url",
      )
      const demand = () => ensureThreadScreen(db, user, session, runtime)
      await Promise.all([
        cli,
        (async () => {
          await exec(
            "timeout",
            "6",
            "sh",
            "-c",
            "until test -f /tmp/requested; do sleep .03; done",
          )
          dispatch = Date.now()
          await Promise.all([demand(), demand()])
          await exec("touch", "/tmp/verified")
        })(),
      ])
    }
    const readyMs = verifiedAt - (mode === "eager" ? start : dispatch)
    assert.equal(counters.allocations, 1)
    assert.equal(counters.vnc, 1)
    await agent("ob-chrome", "--session", session, "url")
    await agent("touch", "/home/agent/.open-bot/vnc/ses_test.hold")
    await assert.rejects(
      agent("ob-chrome", "--session", session, "url"),
      /The user has this screen/,
    )
    // The owner guide resolves its port again after claiming both markers.
    // Test the installed resolver, without substituting a test runtime.port.
    const reservation = crypto.randomUUID()
    await agent("bun", "-e", `
      import {writeFileSync} from "node:fs"
      const f = "/home/agent/.open-bot/vnc/ses_test"
      writeFileSync(f + ".hold", "${reservation}")
      writeFileSync(f + ".login", JSON.stringify({id: "${reservation}", port: 9224}))
    `)
    const resolveLogin = 'import {loginPort} from "/opt/open-bot/nav/login-epoch.ts"; console.log(loginPort("ses_test"))'
    assert.equal(await agent("bun", "-e", resolveLogin), "9224")
    await assert.rejects(agent("env", "OPEN_BOT_LOGIN_EPOCH=" + crypto.randomUUID(),
      "bun", "-e", resolveLogin), /Login screen changed/)
    await assert.rejects(agent("ob-chrome", "--session", session, "tabs"), /Sign-in is in progress/)
    await assert.rejects(agent("bun", "/opt/open-bot/nav/chrome.ts", "9224", session, "tabs"),
      /The user has this screen/)
    await agent("rm", "/home/agent/.open-bot/vnc/ses_test.login", "/home/agent/.open-bot/vnc/ses_test.hold")
    const warm = Date.now()
    await agent("ob-page", "--session", session, "read")
    const warmMs = Date.now() - warm
    await prompt()
    if (mode !== "eager") assert.equal(counters.allocations, 1)
    return {
      mode,
      promptMs,
      promptBytes,
      beforeChrome,
      readyMs,
      warmMs,
      peakBytes: memory("peak") - base,
      ...counters,
    }
  } finally {
    await docker("rm", "-fv", pc, oc).catch(() => {})
    await docker("volume", "rm", volume)
  }
}
try {
  const rows = []
  for (let i = 0; i < rounds; i++)
    for (const m of ["eager", "lazy", "draft"] as const) {
      const row = await run(m)
      rows.push(row)
      console.log(JSON.stringify(row))
    }
  for (const mode of ["eager", "lazy", "draft"]) {
    const sample = rows.filter((r) => r.mode === mode)
    const q = (key: "readyMs" | "beforeChrome", p: number) =>
      sample.map((s) => s[key]).sort((a, b) => a - b)[
        Math.ceil(sample.length * p) - 1
      ]
    console.log(
      JSON.stringify({
        mode,
        rounds,
        medianPeakBeforeChrome: q("beforeChrome", 0.5),
        p50ReadyMs: q("readyMs", 0.5),
        p95ReadyMs: q("readyMs", 0.95),
      }),
    )
  }
} finally {
  await stopBlood()
  db.close()
}
