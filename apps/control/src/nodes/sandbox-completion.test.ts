import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import type { AiApi, AiConfig } from "@open-bot/ai"
import { saveTeamConfig } from "../team"
import {
  type CompletionApproval,
  completionBody,
  completionBroker,
} from "./sandbox-completion"
import { sandboxDigest } from "./sandbox-grant"
import { completionRenewals } from "./sandbox-relay"
import { reserveNodeSandbox, runNodeSandbox } from "./sandbox-session"
import { sandboxFixture } from "./sandbox-test-support"
import { docker, leaseKeys, startListener } from "./ssh-test-support"

function approve(chat: AiApi["chat"]): CompletionApproval {
  const model = {
    id: "instance-chat",
    name: "test",
    context: 4096,
    output: 512,
  }
  const ai: AiConfig = {
    models: {
      chat: model,
      small: { ...model, id: "instance-small" },
      vlm: model,
      embed: { id: "unused", name: "unused", dimension: 8 },
    },
    api: {
      chat,
      async embed() {
        throw Error("unexpected embedding")
      },
    },
  }
  return { ai, prompt: "Answer with a short greeting.", model: "small" }
}
const result = {
  json: {
    id: "private",
    debug: "private",
    choices: [{ message: { role: "assistant", content: "Bonjour!" } }],
    usage: { prompt_tokens: 4, completion_tokens: 3, total_tokens: 7 },
  },
}

test("the broker pins the model and exact prompt, accounts once and drops provider metadata", async () => {
  const { db, login, plan } = sandboxFixture()
  try {
    let calls = 0
    const completion = approve(async (req) => {
      calls++
      expect(req.model.id).toBe("instance-small")
      expect(req.messages).toEqual([
        { role: "user", content: completion.prompt },
      ])
      expect(req.stream).toBe(false)
      expect(req.maxTokens).toBe(512)
      return result
    })
    const grant = reserveNodeSandbox(db, login, { ...plan, completion }, [
      "east",
    ])
    expect(JSON.stringify(grant)).not.toContain(completion.prompt)
    const controller = new AbortController()
    const open = () =>
      completionBroker(db, grant, completion, controller.signal)
    const broker = open()
    expect(broker.poll()).toBe("wait")
    expect(broker.poll()).toBe("wait")
    await Bun.sleep(1)
    expect(broker.poll()).toBe(Buffer.from("Bonjour!").toString("base64"))
    expect(broker.poll()).toBeNull()
    expect(calls).toBe(1)
    expect(db.usageSumSince(login.owner, 0)).toBe(7)
    const replacement = approve(async () => result)
    expect(() =>
      completionBroker(db, grant, replacement, controller.signal),
    ).toThrow()
    const same = completion.ai
    completion.ai = replacement.ai
    expect(broker.current()).toBe(false)
    completion.ai = same
    completion.model = "chat"
    expect(() => open()).toThrow()
    completion.model = "small"
    completion.ai.models.small.id = "changed"
    expect(() => open()).toThrow()
    completion.ai.models.small.id = "instance-small"
    completion.prompt += "!"
    expect(() => open()).toThrow()
    completion.prompt = completion.prompt.slice(0, -1)
    completion.ai.api.chat = async () => result
    expect(() => open()).toThrow()
    for (const prompt of [" ", "x".repeat(2049), "\0"])
      expect(() => completionBody({ ...completion, prompt })).toThrow()
  } finally {
    db.close()
  }
})
test("blocked quota, malformed output and late replies never reach the guest", async () => {
  const { db, login, plan } = sandboxFixture()
  try {
    saveTeamConfig(db, {
      mode: "team",
      quotaDefaultTokens: 1,
      quotaBehavior: "block",
    })
    db.recordUsage({
      userId: login.owner,
      kind: "chat",
      createdAt: Date.now(),
      promptTokens: 1,
      completionTokens: 0,
      totalTokens: 1,
    })
    let calls = 0
    let json: unknown = result.json
    const controller = new AbortController()
    let revoke = false
    const completion = approve(async () => {
      calls++
      if (revoke) controller.abort()
      return { json }
    })
    const grant = reserveNodeSandbox(db, login, { ...plan, completion }, [
      "east",
    ])
    const run = async () => {
      const broker = completionBroker(db, grant, completion, controller.signal)
      expect(broker.poll()).toBe("wait")
      await Bun.sleep(1)
      return broker.poll()
    }
    expect(await run()).toBeNull()
    expect(calls).toBe(0)
    saveTeamConfig(db, { mode: "team", quotaBehavior: "warn" })
    expect(await run()).toBe(Buffer.from("Bonjour!").toString("base64"))
    expect(calls).toBe(1)
    const message = result.json.choices[0].message
    for (const invalid of [
      ...["a".repeat(8193), null, ["tool"], ""].map((content) => ({
        message: { ...message, content },
      })),
      { message, finish_reason: "length" },
      { message, finish_reason: "content_filter" },
      { message: { ...message, tool_calls: false } },
      { message: { ...message, function_call: "" } },
    ]) {
      const before = calls
      json = { choices: [invalid] }
      expect(await run()).toBeNull()
      expect(calls).toBe(before + 1)
    }
    json = result.json
    revoke = true
    expect(await run()).toBeNull()
  } finally {
    db.close()
  }
})

test("a queued model request waits for the first healthy running acknowledgement", async () => {
  const phases: string[] = []
  const replies: string[] = []
  const renew = completionRenewals(
    () => true,
    async (response) => {
      replies.push(response)
    },
  )
  for (let i = 0; i < 3; i++) {
    expect(
      await renew(async (phase, receive) => {
        phases.push(phase)
        receive?.(i === 1 ? "wait" : "b2s=")
        return true
      }),
    ).toBe(true)
  }
  expect(phases).toEqual(["running", "completion", "completion"])
  expect(replies).toEqual(["b2s="])
})
const image = process.env.TEST_NODE_SANDBOX_IMAGE
for (const revoke of [false, true])
  test.skipIf(process.env.TEST_NODE_DOCKER !== "1" || !image)(
    `one approved loopback completion crosses SSH with networking off, revoke=${revoke}`,
    async () => {
      const { db, login, plan } = sandboxFixture(image)
      const cancel = new AbortController()
      let approved = true
      let calls = 0
      let upstream: AbortSignal | undefined
      const completion = approve(async (req) => {
        calls++
        upstream = req.signal
        if (revoke) approved = false
        await Bun.sleep(800)
        return result
      })
      const grant = reserveNodeSandbox(
        db,
        login,
        { ...plan, completion, idleMs: 30000 },
        ["east"],
      )
      const generation = grant.assignment.generation
      const digest = sandboxDigest(grant)
      const dir = mkdtempSync(join(homedir(), ".ob-model-"))
      const find = () =>
        docker(
          "ps",
          "-aq",
          "--no-trunc",
          "--filter",
          `label=open-bot-sandbox-lease=${generation}`,
        )
      let session: ReturnType<typeof runNodeSandbox> | undefined
      let close: (() => Promise<void>) | undefined
      try {
        leaseKeys(dir, "sandbox", grant, digest)
        const { peer, disconnect } = await startListener(dir)
        close = disconnect
        session = runNodeSandbox(
          db,
          grant,
          {
            ...login,
            peer,
            digest,
            input: plan.input,
            completion,
            current: () => approved,
          },
          cancel.signal,
        )
        const running = () =>
          db.placement.activeByGeneration(generation)?.observed === "running"
        for (let i = 0; i < 350 && !running(); i++)
          await Promise.race([
            Bun.sleep(100),
            session.then(() => {
              throw Error("early stop")
            }),
          ])
        expect(running()).toBe(true)
        const id = find()
        expect(docker("inspect", "-f", "{{.HostConfig.NetworkMode}}", id)).toBe(
          "none",
        )
        const client = Bun.spawn(
          [
            "/usr/bin/docker",
            "--host=unix:///var/run/docker.sock",
            "exec",
            id,
            "bun",
            "-e",
            `
 const {apiKey,baseURL}=(await Bun.file("/home/sandbox/.config/opencode/opencode.json").json()).provider["open-bot-sandbox"].options
 const send=(body,token=apiKey,path="/chat/completions")=>fetch(baseURL+path,{method:"POST",body,headers:{authorization:"Bearer "+token,"content-type":"application/json"}})
 const body=${JSON.stringify(completionBody(completion))}
 for(const response of [await send(body,"wrong"),await send(body+" "),await send(body,apiKey,"/embeddings")]){
  if(response.status!==403)process.exit(2)
 }
 console.log("rejected")
 const reply=await send(body)
 if(!reply.ok)process.exit(3)
 const data=await reply.json()
 if(data.choices[0].message.content!=="Bonjour!" || JSON.stringify(data).includes("private"))process.exit(4)
 console.log("delivered")
 if((await send(body)).status!==403)process.exit(5)
 `,
          ],
          { stdout: "pipe", stderr: "ignore", timeout: 25000 },
        )
        const output = await new Response(client.stdout).text()
        const code = await client.exited
        expect(calls).toBe(1)
        if (revoke) {
          expect(output.trim()).toBe("rejected")
          expect(code).not.toBe(0)
        } else {
          expect(code).toBe(0)
          expect(output.trim()).toBe("rejected\ndelivered")
          expect(db.usageSumSince(login.owner, 0)).toBe(7)
          cancel.abort()
        }
        expect(await session).toEqual({ wasRunning: true })
        expect(upstream?.aborted).toBe(true)
        expect(find()).toBe("")
        expect(db.placement.active()).toHaveLength(0)
      } finally {
        cancel.abort()
        await session?.catch(() => {})
        await close?.()
        const id = find()
        if (id) docker("rm", "-f", "-v", id)
        rmSync(dir, { recursive: true, force: true })
        db.close()
      }
    },
    120000,
  )
