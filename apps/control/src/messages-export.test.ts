import { expect, test } from "bun:test"
import { pluginDeliveryPrompt } from "../../../packages/message-sync/plugin-delivery"
import { browserKeyApproval } from "../../../packages/message-sync/plugin-key"
import { reviewReplayErrors } from "./cli-bridge/providers"
import { exportMessages } from "./messages-export"

const sid = "ses_fixture"
const text = (text: string) => ({ type: "text", text })
const marker = "HIDDEN_SENTINEL"
const recall = `<openviking-context source="session-start">${marker}</openviking-context>`

test("both export modes remove hidden context and machine continuations without mutating history", () => {
  const id = "sr_a123"
  const at = "2026-12-19T18:10:52.178Z"
  const messages = [
    { info: { id: "system", role: "system" }, parts: [text(marker)] },
    {
      info: { id: "summary", role: "assistant", summary: true },
      parts: [text(marker)],
    },
    {
      info: {
        id: "ask",
        sessionID: sid,
        role: "user",
        system: marker,
        summary: { diffs: [marker] },
        model: { modelID: "m1", instructions: marker },
        time: { created: 7, other: marker },
      },
      parts: [
        { ...text(marker), synthetic: true },
        { ...text(marker), ignored: true },
        { ...text("Hello"), metadata: marker },
        { type: "file", url: marker },
        { type: "system", text: marker },
      ],
    },
    {
      info: { id: "answer", role: "user" },
      parts: [
        text(
          "[ob-answer:1] My public answer.\nDashboard response for this run only.",
        ),
        text(marker),
      ],
    },
    {
      info: { id: "notice", role: "user" },
      parts: [text(browserKeyApproval(id, at))],
    },
    {
      info: { id: "reply", role: "assistant", parentID: "notice" },
      parts: [text(`${marker} ![screen](open-bot://screen)`)],
    },
    {
      info: {
        id: "last",
        role: "assistant",
        providerID: "codex",
        path: { cwd: marker },
        error: { name: "ProviderError", data: { message: marker } },
      },
      parts: [
        { type: "reasoning", text: `[tool] $ ${marker}` },
        { type: "reasoning", synthetic: true, text: `[tool] $ ${marker}` },
        {
          type: "harness-steps",
          steps: [
            { title: marker },
            {
              id: "1",
              tool: "read",
              title: marker,
              status: "error",
              input: marker,
            },
          ],
        },
        {
          type: "tool",
          tool: "read",
          state: {
            input: { command: marker },
            metadata: marker,
            title: marker,
            status: "completed",
            output: `${recall}diagnostic output`,
            attachments: [
              { url: "data:test,diagnostic attachment", private: marker },
            ],
          },
        },
        { type: "tool", synthetic: true, state: { output: marker } },
        { type: "tool", ignored: true, state: { output: marker } },
        text("Visible reply"),
      ],
    },
  ]
  const before = structuredClone(messages)
  for (const diagnostics of [true, false]) {
    const projected = exportMessages(messages, sid, diagnostics)
    const json = JSON.stringify(projected)
    for (const hidden of [
      marker,
      "openviking-context",
      "ob-answer:",
      id,
      "ob-secret",
      "Dashboard response",
      "open-bot://screen",
    ])
      expect(json).not.toContain(hidden)
    for (const kept of [
      "Hello",
      "My public answer.",
      "Visible reply",
      "browser-approved",
      "ProviderError",
      "completed",
      "Run command",
      "Read file",
    ])
      expect(json).toContain(kept)
    expect(json.includes("diagnostic output")).toBe(diagnostics)
    expect(json.includes("diagnostic attachment")).toBe(diagnostics)
    expect(projected).toHaveLength(5)
    expect(projected[0]).toMatchObject({
      info: { id: "ask", modelID: "m1", time: { created: 7 } },
    })
    expect(messages).toEqual(before)
  }
})

test("exports omit the plugin delivery instruction and preserve commentary", () => {
  const prompt = pluginDeliveryPrompt("cadcraft")
  const question = `${prompt}\nWhat does this mean?`
  const messages = [
    {
      info: { id: "wake", role: "user" },
      parts: [text(prompt.slice(0, 10)), text(prompt.slice(10))],
    },
    { info: { id: "ask", role: "user" }, parts: [text(question)] },
  ]
  for (const diagnostics of [true, false]) {
    expect(exportMessages(messages, sid, diagnostics)).toMatchObject([
      { parts: [] },
      { parts: [text(question)] },
    ])
  }
})

test("both exports retain validated multiline answers and plan decisions, never a private form", () => {
  const edits = "Keep this line.\nAnd the next."
  const rules = `Dashboard response for this run only. ${marker}`
  const answer = (heading: string, response: unknown) =>
    `[ob-answer:q] ${heading}\n${rules}\n${JSON.stringify({ request: { version: 2, context: marker }, response })}`
  const messages = [
    answer(`Réponse du tableau de bord : ${edits}.`, edits),
    answer("Plugin plan v2.", { action: "changes", text: edits }),
    answer("Plugin plan v2.", { action: "start" }),
    answer("Plugin plan v2.", { action: "start", text: marker }),
    answer("Form submitted.", { value: marker }),
  ].map((body, i) => ({
    info: { id: `m${i}`, role: "user" },
    parts: [text(body)],
  }))
  for (const diagnostics of [true, false]) {
    const exported = exportMessages(messages, sid, diagnostics)
    expect(exported).toMatchObject([
      { parts: [text(`Answer: ${edits}`)] },
      { parts: [text(`Plan v2 · Changes requested\n${edits}`)] },
      { parts: [text("Plan v2 · Start development")] },
      { parts: [text("Plan v2")] },
      { parts: [text("Form submitted.")] },
    ])
    expect(JSON.stringify(exported)).not.toContain(marker)
  }
})

test("linked screen instructions stay hidden across text part boundaries", () => {
  for (const parts of [
    [text(`${marker} ![screen](open-bot:`), text("//screen)")],
    [text(marker), text("open-bot://screen")],
    [text(marker), text("open-bot:"), text("//screen")],
  ]) {
    const history = [
      {
        info: { id: "key", role: "user" },
        parts: [text(browserKeyApproval("sr_aa", new Date().toISOString()))],
      },
      { info: { id: "challenge", role: "assistant", parentID: "key" }, parts },
    ]
    for (const diagnostics of [false, true]) {
      const json = JSON.stringify(exportMessages(history, sid, diagnostics))
      expect(json).not.toContain(marker)
      expect(json).toContain("private entry")
    }
  }
})

test("recall can be embedded, fragmented or incomplete in legacy text", () => {
  const history = [
    [
      text("before<openvi"),
      text("king-context>"),
      text(marker),
      text("</openviking-context>after"),
    ],
    [text(`${recall}kept<OPENVIKING-CONTEXT source='recall'>${marker}`)],
    [text(`<openviking-context>${recall}${marker}</openviking-context>tail`)],
    [text(`[ob-answer:2] Dashboard response for this run only. ${marker}`)],
    [
      text(
        `[late wake] This wake was emitted at 2026-12-19T18:10:52.178Z.\n\n[secret request] sr_2a: expired. ${marker}`,
      ),
    ],
  ].map((parts, i) => ({ info: { id: `m${i}`, role: "user" }, parts }))
  const json = JSON.stringify(exportMessages(history, sid, false))
  expect(json).not.toContain(marker)
  expect(json).toContain("beforeafter")
  expect(json).toContain("kept")
  expect(json).toContain("tail")
  expect(json).toContain("expired")
})

test("diagnostics export adds static allowlisted error codes without leaking raw error text, while transcript export omits codes", () => {
  const mkAssistantError = (id: string, error: Record<string, unknown>) => ({
    info: { id, role: "assistant", providerID: "codex", error },
    parts: [],
  })
  const cases: {
    id: string
    error: Record<string, unknown>
    expectedCode: string | undefined
  }[] = [
    {
      id: "m_review_auth",
      error: {
        name: "UnknownError",
        data: {
          message: JSON.stringify({
            message: reviewReplayErrors.review_auth_required,
            type: "cli_bridge_error",
          }),
        },
      },
      expectedCode: "review_auth_required",
    },
    {
      id: "m_review_limit",
      error: {
        name: "UnknownError",
        data: {
          message: JSON.stringify({
            message: reviewReplayErrors.review_rate_limited,
            type: "cli_bridge_error",
          }),
        },
      },
      expectedCode: "review_rate_limited",
    },
    {
      id: "m_review_history",
      error: {
        name: "UnknownError",
        data: {
          message: JSON.stringify({
            message: reviewReplayErrors.review_history_limit,
            type: "cli_bridge_error",
          }),
        },
      },
      expectedCode: "review_history_limit",
    },
    {
      id: "m_legacy_bridge",
      error: {
        name: "UnknownError",
        data: {
          message: JSON.stringify({
            message:
              "Codex isolated review failed. Check sign-in and update the desktop image before resuming.",
            type: "cli_bridge_error",
          }),
        },
      },
      expectedCode: "review_bridge_failed",
    },
    {
      id: "m_rate_401_text",
      error: {
        name: "UnknownError",
        data: {
          message: JSON.stringify({
            message: `Rate limit: retry in 401 seconds (${marker})`,
            type: "cli_bridge_error",
          }),
        },
      },
      expectedCode: "rate_limit",
    },
    {
      id: "m_ctx_401_text",
      error: {
        name: "UnknownError",
        data: {
          message: JSON.stringify({
            message: `Context window exceeded by 401 tokens (${marker})`,
            type: "cli_bridge_error",
          }),
        },
      },
      expectedCode: "context_window_exceeded",
    },
    {
      id: "m_switch_sse",
      error: {
        name: "UnknownError",
        data: {
          message: JSON.stringify({
            message: `Codex account switch in progress ${marker}`,
            type: "account_switch_in_progress",
          }),
        },
      },
      expectedCode: "account_switch_in_progress",
    },
    {
      id: "m_switch_http",
      error: {
        name: "APIError",
        data: {
          statusCode: 503,
          message: marker,
          responseBody: JSON.stringify({
            error: {
              message: `account switch ${marker}`,
              type: "account_switch_in_progress",
            },
          }),
        },
      },
      expectedCode: "account_switch_in_progress",
    },
    {
      id: "m_aborted",
      error: {
        name: "MessageAbortedError",
        data: { message: marker },
      },
      expectedCode: "aborted",
    },
    {
      id: "m_auth_status",
      error: {
        name: "APIError",
        data: { statusCode: 401, message: marker },
      },
      expectedCode: "auth_required",
    },
    {
      id: "m_bridge_generic",
      error: {
        name: "UnknownError",
        data: {
          message: JSON.stringify({
            message: `unexpected failure ${marker}`,
            type: "cli_bridge_error",
          }),
        },
      },
      expectedCode: "cli_bridge_error",
    },
    {
      id: "m_unknown",
      error: {
        name: "ProviderError",
        data: { message: marker },
      },
      expectedCode: undefined,
    },
  ]
  const raw = cases.map((c) => mkAssistantError(c.id, c.error))

  const diag = exportMessages(raw, sid, true) as {
    info: { id: string; error?: { name: string; code?: string } }
  }[]
  expect(JSON.stringify(diag)).not.toContain(marker)
  for (const [i, c] of cases.entries()) {
    expect(diag[i]?.info.error?.code, c.id).toBe(c.expectedCode)
  }

  const transcript = exportMessages(raw, sid, false) as {
    info: { id: string; error?: { name: string; code?: string } }
  }[]
  expect(JSON.stringify(transcript)).not.toContain(marker)
  for (const [i, c] of cases.entries()) {
    expect(transcript[i]?.info.error?.code, c.id).toBeUndefined()
  }
})
