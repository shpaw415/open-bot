import { expect, test } from "bun:test"
import { chmodSync, mkdtempSync, rmSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import type { AiApi } from "@open-bot/ai"
import { confirmsTurn, matchesTurn } from "../../../../images/sandbox/turn"
import { type CompletionApproval, completionBody } from "./sandbox-completion"
import { sandboxDigest } from "./sandbox-grant"
import { reserveNodeSandbox, runNodeSandbox } from "./sandbox-session"
import { sandboxFixture } from "./sandbox-test-support"
import { docker, leaseKeys, startListener } from "./ssh-test-support"

function review(chat: AiApi["chat"]): CompletionApproval {
  const model = {
    id: "private-model",
    name: "test",
    context: 4096,
    output: 512,
  }
  return {
    turn: true,
    model: "chat",
    prompt: "Answer with a greeting.",
    ai: {
      models: {
        chat: model,
        small: { ...model, id: "small" },
        vlm: model,
        embed: { name: "unused", id: "unused", dimension: 8 },
      },
      api: {
        chat,
        async embed() {
          throw Error("unexpected embedding")
        },
      },
    },
  }
}
test("OpenCode accepts only one reviewed user message and a complete matching assistant reply", () => {
  const approved = JSON.parse(
    completionBody(
      review(async () => {
        throw Error()
      }),
    ),
  )
  const system = { role: "system", content: "daemon context" }
  const [user] = approved.messages
  const request = { ...approved, messages: [system, user], stream: true }
  expect(matchesTurn(request, approved)).toBe(true)
  for (const messages of [
    [user],
    [system, user, user],
    [system, { ...user, content: "changed" }],
    [system, { role: "tool", content: user.content }],
  ]) {
    expect(matchesTurn({ ...request, messages }, approved)).toBe(false)
  }
  expect(matchesTurn({ ...request, model: "small" }, approved)).toBe(false)
  const info = {
    role: "assistant",
    agent: "sandbox",
    providerID: "open-bot-sandbox",
    modelID: "chat",
    sessionID: "s",
    id: "msg_123",
    finish: "stop",
  }
  const parts = ["step-start", "text", "step-finish"].map((type) => ({
    type,
    sessionID: "s",
    messageID: "msg_123",
    text: "hello",
  }))
  const reply = { info, parts }
  expect(confirmsTurn(reply, "s", "chat", "hello")).toBe(true)
  for (const changed of [
    { finish: "length" },
    { role: "user" },
    { id: "stale" },
    { sessionID: "other" },
    { error: {} },
    { error: false },
  ])
    expect(
      confirmsTurn(
        { ...reply, info: { ...info, ...changed } },
        "s",
        "chat",
        "hello",
      ),
    ).toBe(false)
  for (const bad of [0, 1, 2]) {
    expect(
      confirmsTurn(
        { ...reply, parts: parts.map((part, i) => (i === bad ? null : part)) },
        "s",
        "chat",
        "hello",
      ),
    ).toBe(false)
  }
  expect(
    confirmsTurn(
      {
        info: { ...info, id: "" },
        parts: parts.map((p) => ({ ...p, messageID: "" })),
      },
      "s",
      "chat",
      "hello",
    ),
  ).toBe(false)
  expect(matchesTurn({ ...request, tools: [{}] }, approved)).toBe(false)
  expect(confirmsTurn(reply, "s", "chat", "changed")).toBe(false)
  expect(
    confirmsTurn(
      { ...reply, parts: [...parts, { type: "tool" }] },
      "s",
      "chat",
      "hello",
    ),
  ).toBe(false)
})
const image = process.env.TEST_NODE_SANDBOX_IMAGE
for (const scenario of [
  "success",
  "revoke",
  "cleanup",
  "node withdrawal",
] as const)
  test.skipIf(!image || process.env.TEST_NODE_DOCKER !== "1")(
    `real sandbox OpenCode turn over SSH: ${scenario}`,
    async () => {
      const { db, login, plan } = sandboxFixture(image)
      const dir = mkdtempSync(join(homedir(), ".ob-turn-"))
      let close: (() => Promise<void>) | undefined
      try {
        let calls = 0
        let approved = true
        let stopped = false
        const completion = review(async (req) => {
          calls++
          expect(req.messages).toEqual([
            { role: "user", content: completion.prompt },
          ])
          expect(req.model.id).toBe("private-model")
          if (scenario === "revoke") approved = false
          return {
            json: {
              choices: [
                {
                  message: { role: "assistant", content: "Hello 世界!" },
                  finish_reason: "stop",
                },
              ],
              usage: { total_tokens: 7 },
            },
          }
        })
        expect(() =>
          reserveNodeSandbox(db, login, { ...plan, completion }, ["east"]),
        ).toThrow()
        const options = { ...plan, input: undefined, completion, idleMs: 30000 }
        expect(() =>
          reserveNodeSandbox(db, login, { ...options, profile: "code" }, [
            "east",
          ]),
        ).toThrow()
        const grant = reserveNodeSandbox(db, login, options, ["east"])
        const digest = sandboxDigest(grant)
        leaseKeys(dir, "sandbox", grant, digest)
        const { peer, disconnect } = await startListener(dir)
        close = disconnect
        if (scenario === "node withdrawal") {
          const stop = db.placement.stop
          db.placement.stop = (node, generation) => {
            const row = stop(node, generation)
            // The node has sent its confirmation. Withdraw its file before
            // it can acknowledge removal to the controller.
            chmodSync(join(dir, "sandbox.json"), 0o400)
            stopped = true
            return row
          }
        }
        const current = () => {
          if (
            db.placement.activeByGeneration(grant.assignment.generation)
              ?.desired === "stopped"
          ) {
            stopped = true
            if (scenario === "cleanup") return false
          }
          return approved
        }
        const approval = { ...login, peer, current, completion, digest }
        const signal = new AbortController().signal
        await expect(
          runNodeSandbox(
            db,
            grant,
            { ...approval, completion: { ...completion, turn: undefined } },
            signal,
          ),
        ).rejects.toThrow()
        const response = await runNodeSandbox(db, grant, approval, signal)
        expect(calls).toBe(1)
        expect(response).toEqual(
          scenario === "success"
            ? { wasRunning: true, answer: "Hello 世界!" }
            : { wasRunning: true },
        )
        if (scenario !== "revoke") expect(stopped).toBe(true)
        expect(db.usageSumSince(login.owner, 0)).toBe(7)
        expect(db.placement.active()).toHaveLength(0)
        expect(
          docker(
            "ps",
            "-aq",
            "--filter",
            `label=open-bot-sandbox-lease=${grant.assignment.generation}`,
          ),
        ).toBe("")
        await expect(
          runNodeSandbox(db, grant, approval, signal),
        ).rejects.toThrow()
      } finally {
        await close?.()
        rmSync(dir, { recursive: true, force: true })
        db.close()
      }
    },
    120000,
  )
