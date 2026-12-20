import { expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runAdapter, superviseAdapter } from "./inference-adapter"

// Only hardcoded trusted fixtures run outside Docker.
function local(program: string) {
  const cwd = mkdtempSync(join(tmpdir(), "adapter-"))
  const child = spawn(process.execPath, ["--no-install", "-e", program], {
    cwd, env: { HOME: cwd }, stdio: ["pipe", "pipe", "ignore"],
  })
  child.once("close", () => rmSync(cwd, { recursive: true, force: true }))
  return { child, async terminate() { child.kill("SIGKILL") } }
}
const fixture = `export default {
  request(chat: Record<string,unknown>) { return { prompt: chat.model, stream: chat.stream } },
  response(value: any, chat: any) { return { model: chat.model, choices: [{message:{role:'assistant', content:value.answer}}] } },
}`
const native = fixture.replace(/}$/, `async *stream(lines: AsyncIterable<string>) {
  for await (const content of lines) yield {object:'chat.completion.chunk',choices:[{delta:{content}}]}
}}`)
const send = async () => new Response('{"answer":"hello"}').body!
const signal = () => new AbortController().signal

test("JSON reply and synthetic SSE use a single nonstreaming request each", async () => {
  for (const stream of [true, false]) {
    const calls: unknown[] = []
    const result = await superviseAdapter(local, 3000, fixture, { model: "m", stream }, async p => {
      calls.push(p)
      return send()
    }, signal())
    const text = await new Response(result).text()
    expect(calls).toEqual([{ prompt: "m", stream: false }])
    if (!stream) expect(JSON.parse(text).choices[0].message.content).toBe("hello")
    else {
      expect(text).toContain('"delta":{"role":"assistant","content":"hello"}')
      expect(text).toContain('"finish_reason":"stop"')
      expect(text.endsWith("data: [DONE]\n\n")).toBe(true)
    }
  }
})

async function exercise(run: typeof runAdapter) {
  let writer!: ReadableStreamDefaultController<Uint8Array>
  const stream = await run(native, {stream:true}, async () => new ReadableStream({
    start(c) { writer = c },
  }), signal(), true)
  const reader = stream.getReader()
  writer.enqueue(Buffer.from([0xc3]))
  await Bun.sleep(20)
  writer.enqueue(Buffer.from([0xa9, 13, 10, 10]))
  async function read() { return new TextDecoder().decode((await reader.read()).value) }
  expect(await read()).toContain('"content":"é"')
  expect(await read()).toContain('"content":""')
  writer.enqueue(Buffer.from("last"))
  writer.close()
  expect(await read()).toContain('"content":"last"')
  expect(await read()).toBe("data: [DONE]\n\n")
  expect((await reader.read()).done).toBe(true)
}
test("native chunks arrive before EOF, including blank and split UTF-8 lines", () =>
  exercise((source, chat, send, signal) => superviseAdapter(local, 3000, source, chat, send, signal)))
test.if(process.env.TEST_ADAPTER_DOCKER === "1")("offline Docker duplex", () => exercise(runAdapter), 35000)

test.if(process.env.TEST_ADAPTER_DOCKER === "1")("Docker cancellation during upstream read", async () => {
  const result = await runAdapter(native, { stream: true }, async () => new ReadableStream(), signal(), true)
  await result.cancel()
}, 10000)

test("oversized source is refused before launch", async () => {
  let launched = false
  await expect(superviseAdapter(() => {
    launched = true
    throw Error()
  }, 3000, "é".repeat(600000), {}, send, signal())).rejects.toThrow("Inference adapter failed")
  expect(launched).toBe(false)
})

test("a forged second request cannot replay send", async () => {
  let calls = 0
  const forged = `console.log('{"request":{}}'); ${native}`
  const result = await superviseAdapter(local, 3000, forged, { stream: true }, async () => {
    calls++
    return send()
  }, signal())
  await expect(result.getReader().read()).rejects.toThrow("Inference adapter failed")
  expect(calls).toBe(1)
})

test("failed response never leaks diagnostics or replays", async () => {
  let calls = 0
  await expect(superviseAdapter(local, 3000, fixture, {}, async () => {
    calls++
    return new Response("private error").body!
  }, signal())).rejects.toThrow(/^Inference adapter failed$/)
  expect(calls).toBe(1)
})

test("downstream cancellation aborts send and cancels upstream", async () => {
  let cancelled = false
  let sent!: AbortSignal
  const result = await superviseAdapter(local, 3000, native, {stream:true}, async (_, s) => {
    sent = s
    return new ReadableStream({ cancel() { cancelled = true } })
  }, signal())
  await result.cancel()
  expect(sent.aborted).toBe(true)
  expect(cancelled).toBe(true)
})

test("deadline ends a stuck request before send", async () => {
  let calls = 0
  await expect(superviseAdapter(local, 150, `while(true){}; ${fixture}`, {}, async () => {
    calls++
    return send()
  }, signal())).rejects.toThrow("Inference adapter failed")
  expect(calls).toBe(0)
})

test.if(process.env.TEST_ADAPTER_DOCKER === "1")("versioned connector emits complete OpenAI replies and chunks",async()=>{
  const source=await Bun.file(import.meta.dir+"/../../../examples/ai-connector/adapter.ts").text()
  for (const stream of [false,true]) {
    const result=await runAdapter(source,{model:"demo",messages:[],stream},async body=>{
      expect(body).toEqual({model:"demo",conversation:[],stream})
      return Response.json({answer:"ok",done:true}).body!
    },signal(),true)
    const text=await new Response(result).text()
    expect(text).toContain('"content":"ok"')
    expect(text.includes("data: [DONE]")).toBe(stream)
  }
},30000)
