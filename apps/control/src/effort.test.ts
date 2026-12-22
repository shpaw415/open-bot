import { afterEach, describe, expect, mock, test } from "bun:test"
import type { Db, Desktop } from "@open-bot/db"
import * as docker from "./docker"

mock.module("./docker", () => ({
  ...docker,
  endpoint: async () => "http://opencode:4096",
}))

const {
  applyModelChoice,
  applyThinkingEffort,
  applyThreadModelChoice,
  clearModelVariants,
  isCompactionUserMessage,
  resolveThreadModel,
  stepLimitReached,
  supportsEffort,
  threadNudgeAgent,
  turnAgent,
  turnSteps,
  validateModelChoice,
} = await import("./effort")

const desktop = (effort: string | null): Desktop =>
  ({
    userId: "user-1",
    llmToken: "t",
    opencodePassword: "pw",
    vikingKey: "v",
    selectedProvider: "prov",
    selectedModel: "default-model",
    thinkingEffort: effort,
    lastActiveAt: 1,
  }) as Desktop

const dbWith = (effort: string | null) =>
  ({
    desktop: (id: string) => (id === "user-1" ? desktop(effort) : null),
  }) as Db

type ThreadRow = {
  sessionId: string
  providerId: string | null
  modelId: string | null
  effort: string | null
}

const dbWithThread = (effort: string | null, row: ThreadRow | null) =>
  ({
    desktop: (id: string) => (id === "user-1" ? desktop(effort) : null),
    threadModel: (userId: string, sessionId: string) =>
      userId === "user-1" && row && row.sessionId === sessionId
        ? { userId, ...row }
        : null,
  }) as Db

const PROVIDER_BODY = {
  connected: ["prov"],
  all: [
    {
      id: "prov",
      models: {
        "reasoning-model": {
          name: "Reasoning",
          variants: { low: {}, medium: {}, high: {} },
        },
        "plain-model": { name: "Plain", variants: {} },
        "default-model": { name: "Default", variants: { low: {} } },
      },
    },
  ],
}

const originalFetch = globalThis.fetch
let providerCalls = 0
let providerOk = true

function installFetch() {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url === "http://opencode:4096/provider") {
      providerCalls += 1
      if (!providerOk) return new Response("boom", { status: 500 })
      return Response.json(PROVIDER_BODY)
    }
    throw new Error(`unexpected fetch ${url}`)
  }) as unknown as typeof fetch
}

afterEach(() => {
  globalThis.fetch = originalFetch
  providerCalls = 0
  providerOk = true
  clearModelVariants("user-1")
})

describe("supportsEffort", () => {
  test("matches variants for the exact model key", () => {
    const map = new Map([
      ["prov/model", ["low", "high"]],
      ["other/model", []],
    ])
    expect(supportsEffort(map, "prov", "model", "high")).toBe(true)
    expect(supportsEffort(map, "prov", "model", "medium")).toBe(false)
    expect(supportsEffort(map, "prov", "missing", "low")).toBe(false)
  })
})

describe("applyThinkingEffort", () => {
  test("stamps the saved effort when the body model supports it", async () => {
    installFetch()
    const body: Record<string, unknown> = {
      parts: [],
      model: { providerID: "prov", modelID: "reasoning-model" },
    }
    await applyThinkingEffort(dbWith("high"), "user-1", body)
    expect(body.variant).toBe("high")
    expect(providerCalls).toBe(1)
  })

  test("falls back to the desktop default model", async () => {
    installFetch()
    const body: Record<string, unknown> = { parts: [] }
    await applyThinkingEffort(dbWith("low"), "user-1", body)
    expect(body.variant).toBe("low")
  })

  test("skips an effort the model does not support", async () => {
    installFetch()
    const body: Record<string, unknown> = {
      parts: [],
      model: { providerID: "prov", modelID: "plain-model" },
    }
    await applyThinkingEffort(dbWith("high"), "user-1", body)
    expect(body.variant).toBeUndefined()
  })

  test("skips when no effort is saved", async () => {
    installFetch()
    const body: Record<string, unknown> = {
      parts: [],
      model: { providerID: "prov", modelID: "reasoning-model" },
    }
    await applyThinkingEffort(dbWith(null), "user-1", body)
    expect(body.variant).toBeUndefined()
    expect(providerCalls).toBe(0)
  })

  test("skips when the desktop is missing", async () => {
    installFetch()
    const body: Record<string, unknown> = { parts: [] }
    await applyThinkingEffort(dbWith("high"), "someone-else", body)
    expect(body.variant).toBeUndefined()
    expect(providerCalls).toBe(0)
  })

  test("fails open when the provider list is unavailable", async () => {
    installFetch()
    providerOk = false
    const body: Record<string, unknown> = { parts: [] }
    await applyThinkingEffort(dbWith("high"), "user-1", body)
    expect(body.variant).toBeUndefined()
  })

  test("an explicit model pick re-targets the saved effort check", async () => {
    installFetch()
    const body: Record<string, unknown> = { parts: [] }
    // Saved effort "high" does not exist on the desktop default model
    // (variants: low) but does on the picked reasoning model.
    await applyModelChoice(dbWith("high"), "user-1", body, {
      providerID: "prov",
      modelID: "reasoning-model",
      effort: null,
    })
    expect(body.model).toEqual({
      providerID: "prov",
      modelID: "reasoning-model",
    })
    expect(body.variant).toBe("high")
  })

  test("an explicit effort wins over the saved one", async () => {
    installFetch()
    const body: Record<string, unknown> = { parts: [] }
    await applyModelChoice(dbWith("low"), "user-1", body, {
      providerID: "prov",
      modelID: "reasoning-model",
      effort: "medium",
    })
    expect(body.variant).toBe("medium")
  })

  test("no pick behaves exactly like the saved-effort stamp", async () => {
    installFetch()
    const body: Record<string, unknown> = { parts: [] }
    await applyModelChoice(dbWith("low"), "user-1", body, null)
    expect(body.model).toBeUndefined()
    expect(body.variant).toBe("low")
  })

  test("caches the provider list and clears on demand", async () => {
    installFetch()
    const first: Record<string, unknown> = { parts: [] }
    const second: Record<string, unknown> = { parts: [] }
    await applyThinkingEffort(dbWith("low"), "user-1", first)
    await applyThinkingEffort(dbWith("low"), "user-1", second)
    expect(providerCalls).toBe(1)
    clearModelVariants("user-1")
    const third: Record<string, unknown> = { parts: [] }
    await applyThinkingEffort(dbWith("low"), "user-1", third)
    expect(providerCalls).toBe(2)
    expect(third.variant).toBe("low")
  })
})

describe("validateModelChoice", () => {
  test("accepts a connected model with one of its effort levels", async () => {
    installFetch()
    expect(
      await validateModelChoice(dbWith(null), "user-1", {
        providerID: "prov",
        modelID: "reasoning-model",
        effort: "high",
      }),
    ).toBeNull()
  })

  test("refuses an unknown model and points at the models list", async () => {
    installFetch()
    const error = await validateModelChoice(dbWith(null), "user-1", {
      providerID: "prov",
      modelID: "nope",
      effort: null,
    })
    expect(error).toMatch(/unknown model "prov\/nope"/)
    expect(error).toMatch(/ob-thread models/)
  })

  test("refuses an effort level the picked model does not offer", async () => {
    installFetch()
    const error = await validateModelChoice(dbWith(null), "user-1", {
      providerID: "prov",
      modelID: "reasoning-model",
      effort: "xhigh",
    })
    expect(error).toMatch(
      /effort "xhigh" is not available on prov\/reasoning-model/,
    )
    expect(error).toMatch(/low, medium, high/)
  })

  test("refuses any effort on a model without levels", async () => {
    installFetch()
    const error = await validateModelChoice(dbWith(null), "user-1", {
      providerID: "prov",
      modelID: "plain-model",
      effort: "high",
    })
    expect(error).toMatch(/no reasoning effort levels/)
  })

  test("an effort-only pick is checked against the desktop default model", async () => {
    installFetch()
    expect(
      await validateModelChoice(dbWith(null), "user-1", {
        providerID: null,
        modelID: null,
        effort: "low",
      }),
    ).toBeNull()
    expect(
      await validateModelChoice(dbWith(null), "user-1", {
        providerID: null,
        modelID: null,
        effort: "high",
      }),
    ).toMatch(/prov\/default-model/)
  })

  test("fails open when the provider list is unavailable", async () => {
    installFetch()
    providerOk = false
    expect(
      await validateModelChoice(dbWith(null), "user-1", {
        providerID: "prov",
        modelID: "nope",
        effort: "xhigh",
      }),
    ).toBeNull()
  })

  test("no pick needs no provider round trip", async () => {
    installFetch()
    expect(await validateModelChoice(dbWith(null), "user-1", null)).toBeNull()
    expect(providerCalls).toBe(0)
  })
})

describe("resolveThreadModel", () => {
  const fallback = {
    providerID: "prov",
    modelID: "default-model",
    thinkingEffort: "low",
  }

  test("no row resolves to the desktop fallback", () => {
    expect(resolveThreadModel(null, fallback)).toEqual({
      providerID: "prov",
      modelID: "default-model",
      thinkingEffort: "low",
      thread: null,
    })
  })

  test("each half falls back independently", () => {
    const modelOnly = resolveThreadModel(
      { providerId: "prov", modelId: "reasoning-model", effort: null },
      fallback,
    )
    expect(modelOnly.modelID).toBe("reasoning-model")
    expect(modelOnly.thinkingEffort).toBe("low")
    const effortOnly = resolveThreadModel(
      { providerId: null, modelId: null, effort: "high" },
      fallback,
    )
    expect(effortOnly.modelID).toBe("default-model")
    expect(effortOnly.thinkingEffort).toBe("high")
  })

  test("a half-written model pair counts as no model pick", () => {
    const resolved = resolveThreadModel(
      { providerId: "prov", modelId: null, effort: null },
      fallback,
    )
    expect(resolved.modelID).toBe("default-model")
    expect(resolved.thread?.providerID).toBeNull()
  })
})

describe("applyThreadModelChoice", () => {
  const row: ThreadRow = {
    sessionId: "ses_a",
    providerId: "prov",
    modelId: "reasoning-model",
    effort: "high",
  }

  test("stamps the thread's stored model + effort when the body has none", async () => {
    installFetch()
    const body: Record<string, unknown> = { parts: [] }
    await applyThreadModelChoice(
      dbWithThread("low", row),
      "user-1",
      "ses_a",
      body,
    )
    expect(body.model).toEqual({
      providerID: "prov",
      modelID: "reasoning-model",
    })
    // The thread effort wins over the desktop's saved "low".
    expect(body.variant).toBe("high")
  })

  test("another thread never inherits the pick (the reported bug)", async () => {
    installFetch()
    const body: Record<string, unknown> = { parts: [] }
    await applyThreadModelChoice(
      dbWithThread("low", row),
      "user-1",
      "ses_b",
      body,
    )
    expect(body.model).toBeUndefined()
    // Only the desktop-default effort stamp remains.
    expect(body.variant).toBe("low")
  })

  test("an explicit body model wins over the stored pick", async () => {
    installFetch()
    const body: Record<string, unknown> = {
      parts: [],
      model: { providerID: "prov", modelID: "plain-model" },
    }
    await applyThreadModelChoice(
      dbWithThread(null, row),
      "user-1",
      "ses_a",
      body,
    )
    expect(body.model).toEqual({ providerID: "prov", modelID: "plain-model" })
    // The stored "high" effort was validated for reasoning-model, not for
    // plain-model (no levels) — it must not ride onto the other model.
    expect(body.variant).toBeUndefined()
  })

  test("no stored pick behaves like the desktop effort stamp", async () => {
    installFetch()
    const body: Record<string, unknown> = { parts: [] }
    await applyThreadModelChoice(
      dbWithThread("low", null),
      "user-1",
      "ses_a",
      body,
    )
    expect(body.model).toBeUndefined()
    expect(body.variant).toBe("low")
  })

  test("an effort-only pick overrides the desktop effort on the default model", async () => {
    installFetch()
    const body: Record<string, unknown> = {
      parts: [],
      model: { providerID: "prov", modelID: "reasoning-model" },
    }
    await applyThreadModelChoice(
      dbWithThread("low", { ...row, providerId: null, modelId: null }),
      "user-1",
      "ses_a",
      body,
    )
    expect(body.variant).toBe("high")
  })
})

// #168: the step count of a turn, across opencode's own mid-turn compaction
// messages (shapes read off the 1.19.6 source, session/compaction.ts).
describe("turnSteps / stepLimitReached (#168)", () => {
  const user = (text = "run the migration") => ({
    info: { id: "u", role: "user", time: { created: 1 } },
    parts: [{ type: "text", text }],
  })
  const step = (n: number, agent = "build") => ({
    info: {
      id: `a${n}`,
      role: "assistant",
      agent,
      time: { created: n, completed: n + 1 },
    },
    parts: [{ type: "tool", callID: `c${n}` }],
  })
  const steps = (from: number, count: number, agent = "build") =>
    Array.from({ length: count }, (_, i) => step(from + i, agent))
  const compactionRequest = (auto = true) => ({
    info: { id: `cr${auto}`, role: "user", time: { created: 1 } },
    parts: [{ type: "compaction", auto }],
  })
  const summary = {
    info: {
      id: "s",
      role: "assistant",
      summary: true,
      mode: "compaction",
      agent: "compaction",
      time: { created: 1 },
    },
    parts: [],
  }
  const continueMessage = {
    info: { id: "cc", role: "user", time: { created: 1 } },
    parts: [
      {
        type: "text",
        synthetic: true,
        metadata: { compaction_continue: true },
        text: "Continue if you have next steps, or stop and ask for clarification if you are unsure how to proceed.",
      },
    ],
  }
  // A turn that auto-compacted once: `before` steps, compaction, `after`.
  const compactedTurn = (before: number, after: number) => [
    user(),
    ...steps(1, before),
    compactionRequest(),
    summary,
    continueMessage,
    ...steps(1000, after),
  ]
  const cut = (messages: unknown, cap = 512) =>
    stepLimitReached({
      messages,
      ranAgent: turnAgent(messages),
      storedAgent: null,
      cap,
    })

  test("a mid-turn compaction is a step: a cut turn reads its cap exactly", () => {
    // Measured on opencode 1.19.6 with a stub provider: with a cap of 6 and
    // one mid-turn compaction the forced text-only reply comes at FIVE main
    // assistant messages — the compaction spent the sixth and left a summary
    // where a main message would be. Counted with its summary the turn
    // reads six; without it a cut turn read five and passed for a clean one,
    // so the cap verdict, the STEP CAP line and the wait warning stayed
    // silent on real turns, which nearly all compact.
    for (const cap of [6, 9]) {
      const once = compactedTurn(cap - 2, 1)
      expect(turnSteps(once), `cap ${cap}`).toBe(cap)
      expect(cut(once, cap), `cap ${cap}`).toEqual({ steps: cap, cap })
      // One step fewer before the compaction: a turn that stopped short.
      expect(cut(compactedTurn(cap - 3, 1), cap), `cap ${cap}`).toBeNull()
    }
    // With no compaction at all the cap is read exactly, as before.
    const plain = [user(), ...steps(1, 6)]
    expect(turnSteps(plain)).toBe(6)
    expect(cut(plain, 6)).toEqual({ steps: 6, cap: 6 })
    // The counter is not reset by the compaction: it keeps adding, and a
    // turn in flight right after one is no verdict yet either way.
    expect(turnSteps(compactedTurn(400, 112))).toBe(513)
    expect(cut(compactedTurn(400, 111))).toEqual({ steps: 512, cap: 512 })
    expect(cut(compactedTurn(400, 110))).toBeNull()
  })

  test("only opencode's compaction messages fail to start a turn", () => {
    const messages = compactedTurn(3, 2)
    expect(isCompactionUserMessage(messages, 0)).toBe(false)
    expect(isCompactionUserMessage(messages, 4)).toBe(true)
    expect(isCompactionUserMessage(messages, 6)).toBe(true)
    // anything that is not a message with parts
    expect(isCompactionUserMessage([null, 7, "x"], 0)).toBe(false)
    expect(isCompactionUserMessage([null, 7, "x"], 1)).toBe(false)
    expect(isCompactionUserMessage([null, 7, "x"], 2)).toBe(false)
  })

  test("after a manual /compact the person's next prompt starts a new turn", () => {
    // A user message that merely follows a summary is a real prompt: counting
    // across it would read an ordinary short turn as a cut.
    const messages = [
      user("first task"),
      ...steps(1, 3),
      compactionRequest(false),
      summary,
      user("now the next task"),
      ...steps(4, 2),
    ]
    expect(turnSteps(messages)).toBe(2)
    expect(cut(messages)).toBeNull()
    expect(
      stepLimitReached({
        messages,
        ranAgent: "build",
        storedAgent: null,
        cap: 2,
      }),
    ).toEqual({
      steps: 2,
      cap: 2,
    })
  })

  test("in flight right after a compaction is not a finished turn", () => {
    // The turn ends on opencode's "Continue…": nothing has been answered yet,
    // so no verdict — even when the partial count already passes a lowered cap.
    expect(cut(compactedTurn(400, 0), 256)).toBeNull()
    // and a turn whose last step is still open
    const open = [
      user(),
      {
        info: {
          id: "a",
          role: "assistant",
          agent: "build",
          time: { created: 1 },
        },
        parts: [],
      },
    ]
    expect(cut(open, 1)).toBeNull()
  })

  test("the agent that ran the turn beats the stored binding", () => {
    const messages = [user(), ...steps(1, 3, "build-unlimited")]
    expect(turnAgent(messages)).toBe("build-unlimited")
    expect(
      stepLimitReached({
        messages,
        ranAgent: turnAgent(messages),
        storedAgent: "build",
        cap: 1,
      }),
    ).toBeNull()
    // an unknown agent never counts as ours
    const plugin = [user(), ...steps(1, 3, "plugin-agent")]
    expect(
      stepLimitReached({
        messages: plugin,
        ranAgent: "plugin-agent",
        storedAgent: null,
        cap: 1,
      }),
    ).toBeNull()
    // nothing recorded on the messages: the stored binding decides
    const bare = [
      user(),
      {
        info: {
          id: "a",
          role: "assistant",
          time: { created: 1, completed: 2 },
        },
        parts: [],
      },
    ]
    expect(
      stepLimitReached({
        messages: bare,
        ranAgent: null,
        storedAgent: "build-unlimited",
        cap: 1,
      }),
    ).toBeNull()
    expect(
      stepLimitReached({
        messages: bare,
        ranAgent: null,
        storedAgent: null,
        cap: 1,
      }),
    ).toEqual({ steps: 1, cap: 1 })
  })

  test("an unreadable list, no turn, or a bad cap is never a cut", () => {
    expect(turnSteps(null)).toBeNull()
    expect(turnSteps("nope")).toBeNull()
    expect(turnSteps([step(1), step(2)])).toBeNull()
    expect(cut(null)).toBeNull()
    expect(cut(compactedTurn(400, 112), 0)).toBeNull()
    expect(cut(compactedTurn(400, 112), 1.5)).toBeNull()
  })
})

describe("threadNudgeAgent (#168)", () => {
  const db = (agent: string | null) =>
    ({
      threadModel: () =>
        agent === null
          ? null
          : {
              sessionId: "s",
              providerId: null,
              modelId: null,
              effort: null,
              agent,
            },
    }) as unknown as Db

  test("a bound thread is nudged on its own agent, anything else on the capped default", () => {
    expect(threadNudgeAgent(db("build-unlimited"), "u", "s")).toBe(
      "build-unlimited",
    )
    expect(threadNudgeAgent(db("build"), "u", "s")).toBe("build")
    expect(threadNudgeAgent(db(null), "u", "s")).toBe("build")
    // a value opencode would refuse is never sent upstream
    expect(threadNudgeAgent(db("plugin-agent"), "u", "s")).toBe("build")
    expect(threadNudgeAgent({} as Db, "u", "s")).toBe("build")
  })
})

test("confirmed Workers AI retirements fail before dispatch and never change saved picks", async () => {
  const modelID = "@cf/meta/llama-3.2-1b-instruct"
  const providerID = "cloudflare-workers-ai"
  const saved = { ...desktop(null), selectedProvider: providerID, selectedModel: modelID }
  const db = { desktop: () => saved } as unknown as Db
  expect(await validateModelChoice(db, "user-1", { providerID, modelID, effort: null })).toContain("retired")
  await expect(applyThreadModelChoice(db, "user-1", "thread", {})).rejects.toMatchObject({ code: "model_retired" })
  const body = { model: { providerID: "custom", modelID } }
  await applyThreadModelChoice(db, "user-1", "thread", body)
  expect(body.model.providerID).toBe("custom")
  expect(saved.selectedModel).toEqual(modelID)
})
