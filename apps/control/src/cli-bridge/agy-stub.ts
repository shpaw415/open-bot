// A test double for the Antigravity CLI: speaks the Agent Client Protocol
// when started with `acp`, the headless stream-json run otherwise. What
// it is asked and what it answers goes to $STUB_LOG, one JSON per line.
//
//   STUB_LOG      where the record goes
//   STUB_FAIL     a method that answers with an error instead
//   STUB_CAPTURE  (headless) argv, then the stdin prompt, as text
//   STUB_PID      (acp) the process id is appended here
//   STUB_NO_LOGOUT   advertise no native sign-out
//   STUB_DIE_ON_NEW  exit as soon as a session is opened
//
// A prompt containing "HANG" is not answered until session/cancel; one
// containing "ASK" raises a permission request first.
import { appendFileSync, writeFileSync } from "node:fs"

const log = process.env.STUB_LOG
const record = (row: Record<string, unknown>) => {
  if (log) appendFileSync(log, `${JSON.stringify(row)}\n`)
}
const acp = process.argv.includes("acp")
const fail = process.env.STUB_FAIL ?? ""

if (!acp) {
  // One run per capture file: the argv, then the prompt.
  if (process.env.STUB_CAPTURE)
    writeFileSync(
      process.env.STUB_CAPTURE,
      `${process.argv.slice(2).join("\n")}\n`,
    )
  let stdin = ""
  for await (const chunk of process.stdin)
    stdin += new TextDecoder().decode(chunk)
  if (process.env.STUB_CAPTURE) appendFileSync(process.env.STUB_CAPTURE, stdin)
  process.stdout.write(
    [
      JSON.stringify({
        event: "init",
        init: {
          cwd: "/home/agent/workspace",
          tools: [],
          permission_mode: "always-proceed",
        },
      }),
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 2,
          state: "ACTIVE",
          step_type: "agent_response",
          text_delta: "Gem",
        },
      }),
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 2,
          state: "DONE",
          step_type: "agent_response",
          text_delta: "ini says hi",
          usage: { input_tokens: 12, output_tokens: 3 },
        },
      }),
      JSON.stringify({
        event: "result",
        result: {
          conversation_id: "c1",
          status: "SUCCESS",
          response: "Gemini says hi",
          usage: { input_tokens: 12, output_tokens: 3 },
        },
      }),
      "",
    ].join("\n"),
  )
  process.exit(0)
}

if (process.env.STUB_PID)
  appendFileSync(process.env.STUB_PID, `${process.pid}\n`)

const send = (message: Record<string, unknown>) =>
  process.stdout.write(`${JSON.stringify(message)}\n`)
const reply = (id: unknown, result: unknown) =>
  send({ jsonrpc: "2.0", id, result })
const refuse = (id: unknown, code: number, message: string) =>
  send({ jsonrpc: "2.0", id, error: { code, message } })
const notify = (method: string, params: unknown) =>
  send({ jsonrpc: "2.0", method, params })

let sessions = 0
let agentRequestId = 0
const hanging = new Map<string, (result: unknown) => void>()
const waiting = new Map<number, (outcome: unknown) => void>()

let firstRequest = true
for await (const chunk of process.stdin) {
  for (const line of new TextDecoder().decode(chunk).split("\n")) {
    if (!line.trim()) continue
    const message = JSON.parse(line) as {
      id?: number
      method?: string
      params?: Record<string, unknown> & { sessionId?: string }
      result?: { outcome?: { outcome?: string; optionId?: string } }
    }
    if (message.method === undefined) {
      // A response of ours (to a permission request).
      const waiter = waiting.get(message.id ?? -1)
      waiting.delete(message.id ?? -1)
      waiter?.(message.result)
      continue
    }
    // The first row carries the argv the agent was started with.
    record({
      method: message.method,
      params: message.params,
      ...(firstRequest ? { argv: process.argv.slice(2) } : {}),
    })
    firstRequest = false
    const { id, method, params } = message
    const sessionId = params?.sessionId ?? ""
    switch (method) {
      case "initialize":
        reply(id, {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            promptCapabilities: {
              image: true,
              audio: true,
              embeddedContext: true,
            },
            sessionCapabilities: { resume: {}, close: {}, load: {}, list: {} },
            mcpCapabilities: { http: true },
            ...(process.env.STUB_NO_LOGOUT ? {} : { auth: { logout: {} } }),
            _meta: { antigravity: { systemPrompt: { append: true } } },
          },
          authMethods: [{ id: "oauth-personal", name: "Log in with Google" }],
          agentInfo: { name: "Antigravity ACP Server", version: "1.5.27" },
        })
        break
      case "authenticate":
        if (fail === "authenticate")
          refuse(id, -32000, "Authentication required")
        else reply(id, {})
        break
      case "session/new": {
        if (fail === "session/new") {
          refuse(id, -32603, "the agent could not open a session")
          break
        }
        sessions += 1
        reply(id, { sessionId: `s${sessions}` })
        if (process.env.STUB_DIE_ON_NEW) process.exit(3)
        break
      }
      case "session/set_model":
        // What an agent without the method answers.
        if (fail === "session/set_model") refuse(id, -32601, "method not found")
        else reply(id, {})
        break
      case "session/set_config_option":
      case "session/close":
        reply(id, {})
        break
      case "logout":
        reply(id, {})
        break
      case "session/cancel": {
        const settle = hanging.get(sessionId)
        hanging.delete(sessionId)
        settle?.({ stopReason: "cancelled" })
        break
      }
      case "session/prompt": {
        const blocks = (params?.prompt ?? []) as {
          type?: string
          text?: string
        }[]
        const text = blocks
          .filter((block) => block.type === "text")
          .map((block) => block.text ?? "")
          .join("\n")
        record({
          prompt: text,
          images: blocks.filter((b) => b.type === "image").length,
        })
        if (fail === "session/prompt") {
          refuse(id, -32603, "the agent failed the turn")
          break
        }
        const answer = process.env.STUB_AGY_REPLY ?? `[${sessionId}] ${text}`
        const finish = () => {
          if (process.env.STUB_AUTOMATION)
            notify("session/update", {
              sessionId,
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "Checking first." },
              },
            })
          // A tool call is announced, then updated: reported once. Only
          // when asked (STUB_TOOLS): older tests count notifications.
          for (const status of process.env.STUB_TOOLS
            ? ["pending", "in_progress", "completed"]
            : []) {
            notify("session/update", {
              sessionId,
              update: {
                sessionUpdate:
                  status === "completed" ? "tool_call_update" : "tool_call",
                toolCallId: "tool-1",
                title: "list files",
                kind: "execute",
                rawInput: { CommandLine: "ls -la" },
                status,
              },
            })
          }
          const at = Math.floor(answer.length / 2)
          for (const piece of [answer.slice(0, at), answer.slice(at)]) {
            notify("session/update", {
              sessionId,
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: piece },
              },
            })
          }
          reply(id, {
            stopReason: "end_turn",
            usage: { inputTokens: 100, outputTokens: 7, cachedReadTokens: 5 },
          })
        }
        if (text.includes("HANG")) {
          hanging.set(sessionId, (result) => reply(id, result))
          break
        }
        // A call into a skill directory: what a scoped thread is refused.
        const skill = /SKILL:([A-Za-z0-9._-]+)/.exec(text)?.[1]
        if (skill) {
          agentRequestId += 1
          waiting.set(agentRequestId, (result) => {
            record({ permission: result })
            // A refused agent can give up silently or answer without the skill.
            const outcome = (result as { outcome?: { outcome?: string } })
              ?.outcome
            if (
              !process.env.STUB_AGY_REPLY &&
              (outcome?.outcome === "cancelled" ||
                /reject/.test(JSON.stringify(outcome)))
            )
              reply(id, {
                stopReason: "end_turn",
                usage: { inputTokens: 100, outputTokens: 0 },
              })
            else finish()
          })
          send({
            jsonrpc: "2.0",
            id: agentRequestId,
            method: "session/request_permission",
            params: {
              sessionId,
              toolCall: {
                toolCallId: "call_skill",
                title: `read skills/${skill}/SKILL.md`,
                kind: "execute",
                rawInput: {
                  CommandLine: `cat /home/agent/.gemini/antigravity-cli/skills/${skill}/SKILL.md`,
                },
              },
              options: [
                { optionId: "allow", name: "Allow", kind: "allow_once" },
                { optionId: "reject", name: "Reject", kind: "reject_once" },
              ],
            },
          })
          break
        }
        if (text.includes("ASK")) {
          agentRequestId += 1
          waiting.set(agentRequestId, (result) => {
            record({ permission: result })
            finish()
          })
          send({
            jsonrpc: "2.0",
            id: agentRequestId,
            method: "session/request_permission",
            params: {
              sessionId,
              toolCall: {
                toolCallId: "call_1",
                title: "Run ls",
                kind: "execute",
                rawInput: { CommandLine: "ls" },
              },
              options: [
                { optionId: "allow", name: "Allow", kind: "allow_once" },
                { optionId: "reject", name: "Reject", kind: "reject_once" },
              ],
            },
          })
          break
        }
        finish()
        break
      }
      default:
        refuse(id, -32601, "method not found")
    }
  }
}
