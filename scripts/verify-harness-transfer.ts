// Offline integration test. Run with bun scripts/verify-harness-transfer.ts.
// Exercise the desktop's real OpenCode history conversion, bridge and seed
// plugin. All five model endpoints are test doubles inside the container.
import assert from "node:assert/strict"
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { resolve } from "node:path"

if (process.argv[2] !== "--inside") {
  const root = resolve(import.meta.dir, "..")
  const run = Bun.spawn(
    [
      "docker",
      "run",
      "--rm",
      "--network",
      "none",
      "--user",
      "agent",
      "-v",
      `${root}/apps/control/src/cli-bridge:/opt/open-bot/cli-bridge:ro`,
      "-v",
      `${root}/images/opencode/seed/plugins/tool-guards.ts:/tmp/tool-guards.ts:ro`,
      "-v",
      `${import.meta.path}:/tmp/transfer.ts:ro`,
      "-v",
      `${root}/scripts/chat-context-trace.json:/tmp/chat-context-trace.json:ro`,
      "--entrypoint",
      "bun",
      "open-bot-opencode:local",
      "/tmp/transfer.ts",
      "--inside",
    ],
    { stdout: "inherit", stderr: "inherit" },
  )
  process.exit(await run.exited)
}

const bridge = "/opt/open-bot/cli-bridge"
const { CRON_FINAL_REPLY, mergeCliProviderConfig } = await import(`${bridge}/providers.ts`)
const { createBridge } = await import(`${bridge}/server.ts`)
const workspace = `${homedir()}/workspace`
mkdirSync(workspace, { recursive: true })
process.chdir(workspace)
for (const kind of ["claude", "codex", "muse", "agy"]) {
  const stub = kind === "agy" ? "agy-stub.ts" : `harness-stub.ts ${kind}`
  const path = `/tmp/${kind}`
  writeFileSync(path, `#!/bin/sh\nexec bun ${bridge}/${stub} "$@"\n`, {
    mode: 0o755,
  })
  process.env[`OPEN_BOT_${kind.toUpperCase()}_BIN`] = path
}
Object.assign(process.env, {
  STUB_LOG: "/tmp/agy.log",
  STUB_CAPTURE: "/tmp/cli.log",
  STUB_TOOLS: "1",
  STUB_AGY_REPLY: "agy-reply",
})
let nativeReply = "native-reply"
let nativePrompt = ""
let scenario = ""
const calls: string[] = []
const native = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    nativePrompt = JSON.stringify((await req.json()).messages)
    const step = scenario ? calls.push(nativePrompt) : 0
    if (step === 1 && scenario === "overflow")
      return Response.json(
        {
          error: {
            message: "maximum context length exceeded",
            code: "context_length_exceeded",
          },
        },
        { status: 400 },
      )
    const tool = step === 1 && scenario !== "idle"
    if (step === 2 && scenario === "failure")
      return Response.json(
        { error: { message: "summary refused" } },
        { status: 400 },
      )
    // The native summarizer can absorb the most recent user request.
    // Echo only markers it actually received, so a dropped task fails the test.
    const text = !scenario
      ? nativeReply
      : step === 2
        ? "summary-of-" +
          ["original-task", "next-task", "recent test note"]
            .filter((tag) => nativePrompt.includes(tag))
            .join(" ")
        : "fixture-reply"
    const delta = tool
      ? {
          role: "assistant",
          tool_calls: [
            {
              index: 0,
              id: "call_1",
              type: "function",
              function: {
                name: "read",
                arguments: JSON.stringify({
                  filePath: workspace + "/note.txt",
                }),
              },
            },
          ],
        }
      : { role: "assistant", content: text }
    const chunks = [delta, {}].map(
      (delta, i) =>
        "data: " +
        JSON.stringify({
          id: "c1",
          model: "mock",
          object: "chat.completion.chunk",
          created: 12345,
          ...(step &&
            i && {
              usage: {
                prompt_tokens: step === 1 ? 9900 : 1400,
                completion_tokens: 100,
                total_tokens: step === 1 ? 10000 : 1500,
              },
            }),
          choices: [
            {
              index: 0,
              delta,
              finish_reason: i ? (tool ? "tool_calls" : "stop") : null,
            },
          ],
        }) +
        "\n\n",
    )
    return new Response(`${chunks.join("")}data: [DONE]\n\n`, {
      headers: { "Content-Type": "text/event-stream" },
    })
  },
})
const configDir = `${homedir()}/.config/opencode`
cpSync("/opt/open-bot/plugin-deps", configDir, { recursive: true })
const config = mergeCliProviderConfig({ plugin: ["/tmp/tool-guards.ts"] })
for (const id in config.provider) config.provider[id].options.apiKey = "fixture"
config.provider.native = {
  name: "Native",
  npm: "@ai-sdk/openai-compatible",
  options: { apiKey: "fixture", baseURL: `${native.url.origin}/v1` },
  models: {
    tiny: { name: "Tiny", limit: { context: 12000, output: 2000 } },
    mock: { name: "Mock", limit: { context: 125000, output: 10000 } },
  },
}
writeFileSync(`${configDir}/opencode.json`, JSON.stringify(config))
let server = createBridge({ workspace, logPath: "/tmp/bridge.log" })
const oc = Bun.spawn(["opencode", "serve", "--port", "4931"], {
  env: {
    ...process.env,
    OPENCODE_DISABLE_AUTOUPDATE: "1",
    OPENCODE_DISABLE_DEFAULT_PLUGINS: "1",
    OPENCODE_DISABLE_MODELS_FETCH: "1",
  },
  stderr: "inherit",
})
async function call(path: string, data?: unknown) {
  const response = await fetch(`http://127.0.0.1:4931/${path}`, {
    method: data ? "POST" : "GET",
    body: JSON.stringify(data),
    headers: { "content-type": "application/json" },
    signal: AbortSignal.timeout(30000),
  })
  if (!response.ok) throw new Error(await response.text())
  return response.json()
}
function rows(path: string) {
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
}

try {
  for (let attempt = 0; ; attempt++) {
    try {
      await call("global/health")
      break
    } catch (error) {
      if (attempt >= 80) throw error
      await Bun.sleep(200)
    }
  }
  const { id } = await call("session", { title: "Handoff test" })
  const system = `This thread's screen id (also your session id, for ob-thread --from) is ${id}. <open-bot-persona-revision value="aaaaaaaa"/> <open-bot-persona-scope skills="" mcp=""/>`
  const models = [
    ["native", "mock"],
    ["codex", "gpt-6.2-sol"],
    ["claude-code", "haiku"],
    ["muse-code", "default"],
    ["antigravity", "gemini-4-hydrogen-high"],
  ] as const
  // Each ordered pair once, in a single thread.
  const route = [
    0, 1, 0, 2, 0, 3, 0, 4, 1, 2, 1, 3, 1, 4, 2, 3, 2, 4, 3, 4, 0,
  ] as const
  const history: string[] = []
  const held = new Map<string, number>()
  for (const [i, index] of route.entries()) {
    const [providerID, modelID] = models[index]
    const tag = `question-${i}-${providerID}`
    const msg = await call(`session/${id}/message`, {
      model: { providerID, modelID },
      system,
      parts: [{ type: "text", text: tag }],
    })
    assert.ifError(msg.info.error)
    const answer = msg.parts.find(
      (p: { type: string }) => p.type === "text",
    )?.text
    assert.ok(answer)
    let prompt = nativePrompt
    const start = held.get(providerID) ?? 0
    if (index) {
      const log = index === 4 ? "/tmp/agy.log" : "/tmp/cli.log"
      prompt = rows(log)
        .filter((r) => r.prompt)
        .at(-1).prompt
      assert.equal(
        rows("/tmp/bridge.log").at(-1).acp,
        start ? "handoff" : "new",
      )
      assert.ok(
        msg.parts.some(
          (p: { type: string; text?: string }) =>
            p.type === "reasoning" && p.text?.includes('"preview":"ls -la"'),
        ),
      )
      held.set(providerID, history.length + 2)
    }
    assert.doesNotMatch(prompt, /\[ob-step\]|\[tool\]|ls -la/)
    const expected = [...history.slice(start), tag]
    for (const word of new Set([...history, tag])) {
      assert.equal(
        prompt.split(word).length - 1,
        expected.filter((v) => v === word).length,
        `${providerID} turn ${i} incorrect count for ${word}`,
      )
    }
    history.push(tag, answer)
  }
  const stored = await call(`session/${id}/message`)
  assert.equal(JSON.stringify(stored).split("[ob-step]").length - 1, 32)
  // Losing every live session must still recover from OpenCode history.
  const recover = async (text: string) => {
    const result = await call(`session/${id}/message`, {
      model: { providerID: "codex", modelID: "gpt-6.2-sol" },
      system,
      parts: [{ type: "text", text }],
    })
    assert.ifError(result.info.error)
    assert.equal(rows("/tmp/bridge.log").at(-1).acp, "new")
    const prompt = rows("/tmp/cli.log")
      .filter((r) => r.prompt)
      .at(-1).prompt
    assert.ok(prompt.includes(text))
    assert.doesNotMatch(prompt, /\[ob-step\]|\[tool\]|ls -la/)
    return prompt
  }
  await server.stop(true)
  server = createBridge({ workspace, logPath: "/tmp/bridge.log" })
  const restored = await recover("after restart")
  for (const word of history) assert.ok(restored.includes(word))
  nativePrompt = ""
  nativeReply = "summary-of-previous-work"
  await call(`session/${id}/summarize`, {
    providerID: "native",
    modelID: "mock",
    auto: false,
  })
  assert.match(nativePrompt, /question-0-native/)
  assert.doesNotMatch(nativePrompt, /\[ob-step\]|\[tool\]|ls -la/)
  const compacted = await recover("after compaction")
  assert.match(compacted, /summary-of-previous-work/)
  writeFileSync(workspace + "/note.txt", "recent test note")
  const settings = await call("config")
  assert.notEqual(settings.compaction?.auto, false)
  const catalog = await call("provider")
  const tiny = catalog.all.find((p: { id: string }) => p.id === "native").models
    .tiny
  assert.equal(tiny.limit.context - tiny.limit.output, 10000)
  const trace = await Bun.file("/tmp/chat-context-trace.json").json()
  const stream = await fetch("http://127.0.0.1:4931/event")
  const events: any[] = []
  const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader()
  const collect = (async () => {
    let buffer = ""
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) return
      const lines = (buffer + chunk.value).split("\n")
      buffer = lines.pop()!
      for (const line of lines)
        if (line.startsWith("data:")) events.push(JSON.parse(line.slice(5)))
    }
  })()
  for (scenario of ["tool", "idle", "failure", "overflow"]) {
    calls.length = 0
    const session = await call("session", { title: "Automatic " + scenario })
    const send = (modelID: string, text: string) =>
      call(`session/${session.id}/message`, {
        model: { providerID: "native", modelID },
        parts: [{ type: "text", text }],
      })
    if (scenario === "idle") await send("mock", "original-task")
    await send("tiny", scenario === "idle" ? "next-task" : "original-task")
    console.log("Testing auto-compaction:", scenario)
    const rows = await call(`session/${session.id}/message`)
    assert.equal(calls.length, scenario === "failure" ? 2 : 3)
    if (scenario !== "overflow")
      assert.ok(calls[1]!.includes("original-task"), scenario)
    const summary = rows.find((r: any) => r.info.summary === true)
    if (scenario === "failure") {
      assert.ok(summary.info.error)
      continue
    }
    assert.ifError(summary.info.error)
    assert.ok(
      calls[2]!.includes("summary-of-") && calls[2]!.includes("original-task"),
      scenario,
    )
    if (scenario === "tool") assert.ok(calls[2]!.includes("recent test note"))
    if (scenario === "idle") assert.ok(calls[2]!.includes("next-task"))
    if (scenario !== "tool") continue
    for (
      let i = 0;
      i < 100 &&
      !events.some(
        (e) =>
          e.type === "session.idle" && e.properties.sessionID === session.id,
      );
      i++
    )
      await Bun.sleep(10)
    const actual = events.filter((e) => {
      const p = e.properties
      return (
        (p.info?.sessionID ?? p.part?.sessionID ?? p.sessionID) === session.id
      )
    })
    const ids = new Map<string, string>()
    let cursor = 0
    for (const expected of trace) {
      const matches = (value: any, sample: any, key = ""): boolean => {
        if (["id", "parentID", "messageID"].includes(key))
          return value && (!ids.has(sample) || ids.get(sample) === value)
        if (typeof sample !== "object") return sample === value
        return (
          !!value &&
          Object.keys(sample).every((k) => matches(value[k], sample[k], k))
        )
      }
      while (cursor < actual.length && !matches(actual[cursor], expected))
        cursor++
      assert.ok(cursor < actual.length, JSON.stringify(expected))
      const key = expected.properties.info ?? expected.properties.part
      const row = actual[cursor++].properties
      if (key) ids.set(key.id, (row.info ?? row.part).id)
    }
  }
  await reader.cancel()
  await collect
  // OpenCode must forward the automation system instruction and persist
  // exactly the final reply, even when the CLI streamed progress first.
  const decision = '[ob-ask]{"kind":"decision","title":"Pick","question":"Which?","options":["A","B","C"]}'
  process.env.STUB_AUTOMATION = decision
  await server.stop(true)
  server = createBridge({ workspace, logPath: "/tmp/bridge.log" })
  const run = await call("session", { title: "cron-run: test" })
  const result = await call(`session/${run.id}/message`, {
    model: { providerID: "codex", modelID: "gpt-6.2-sol" },
    system: `${system}\n\n${CRON_FINAL_REPLY}`,
    parts: [{ type: "text", text: "[cron: test]\nCheck files and ask for a decision." }],
  })
  assert.ifError(result.info.error)
  assert.equal(result.info.finish, "stop")
  const saved = (await call(`session/${run.id}/message?limit=1`)).at(-1)
  assert.equal(saved.info.id, result.info.id)
  assert.deepEqual(saved.parts.filter((p: any) => p.type === "text").map((p: any) => p.text), [decision])
  console.log(
    "Passed all 20 switches, persisted activity, restart, compaction and cron final reply",
  )
} finally {
  oc.kill()
  native.stop(true)
  server.stop(true)
}
// The bridge intentionally keeps live CLI processes for later requests.
// End this disposable container once the assertions have run.
process.exit(0)
