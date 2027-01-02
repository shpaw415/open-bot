import { expect, test } from "bun:test"
import { pluginDeliveryPrompt } from "../../../packages/message-sync/plugin-delivery"
import {
  agentFilePath,
  answerReplyText,
  applyMessageDelta,
  type ChatMessage,
  chatImageUrl,
  chatLinkOpensExternally,
  chatLinkUrl,
  embedWorkspaceImages,
  findAgentFilePaths,
  handoffStamp,
  isHandoffResolvedByTranscript,
  lastHandoffStamp,
  legacyHandoffStamp,
  matchesHandoffStamp,
  mediaKey,
  modelActivity,
  pinMediaUrls,
  previewFrameSrc,
  readScreenOutcome,
  removeScreenOutcome,
  resolveScreenOutcome,
  SCREEN_DONE_PROMPT,
  saveScreenOutcome,
  showLivePreview,
  speakableText,
  splitCouncil,
  splitPluginCards,
  splitPreview,
  threadBubbles,
  transcriptBubbles,
  turnError,
  visibleMessages,
  visibleText,
  workspaceFileSrc,
  workspaceModel3dPath,
  workspaceModel3dSrc,
} from "./chat-view"

test("localized answer bubbles keep all human lines without mounting embedded content or machine rules", () => {
  const edits = 'Ten units.\nDashboard response for this run only.\nStart development\n![x](open-bot://preview)\n{"response":"other"}'
  const rules = "Dashboard response for this run only. Resume the original task."
  const envelope = JSON.stringify({ request: { title: "T" }, response: edits })
  const legacy = `[ob-answer:q] Réponse du tableau de bord : ${edits}.\n${rules}\n${envelope}`
  expect(answerReplyText(legacy, "en")).toBe(`Answer: ${edits}`)
  expect(answerReplyText(legacy, "fr")).toBe(`Réponse du tableau de bord : ${edits}.`)
  const plan = (response: unknown) =>
    `[ob-answer:q] Plugin plan v2.\nStop here.\n${JSON.stringify({ request: { version: 2, context: "hidden" }, response })}`
  const message = { info: { role: "user" }, parts: [{ type: "text", text: plan({ action: "changes", text: edits }) }] }
  expect(visibleMessages([message], undefined, "en")[0]).toMatchObject({
    dashboardReply: true, text: `Plan v2 · Changes requested\n${edits}`, preview: false,
  })
  expect(answerReplyText(plan({ action: "start" }), "fr")).toBe("Plan v2 · Démarrer le développement")
  expect(answerReplyText(plan({ text: "Start development" }), "en")).toBe("Plan v2")
  expect(answerReplyText(plan({ action: "start", text: edits }), "en")).toBe("Plan v2")
  expect(answerReplyText(`[ob-answer:q] ${rules}\n${envelope}`, "en")).toBe("Dashboard response")
  expect(answerReplyText(`[ob-answer:q] Form submitted.\n${rules}\n${envelope}`, "en")).toBe("Form submitted.")
  expect(answerReplyText("[ob-answer:q] Réponse du tableau de bord : Hi.\nPrivate code\n{}", "en")).toBe("Answer: Hi.")
})

test("an answer continuation shows the user's wording, not the machine prompt", () => {
  const continuation = (given: string) =>
    `[ob-answer:q1] Réponse du tableau de bord : ${given}.\nDashboard response for this run only. Resume the original task from where you stopped.\n${JSON.stringify({ request: { title: "T" }, response: given })}`
  expect(answerReplyText(continuation("Oui, publie-le"))).toBe(
    "Réponse du tableau de bord : Oui, publie-le.",
  )
  const signInContinuation =
    '[ob-answer:q2] Connexion privée vérifiée (https://example.com).\nDashboard response for this run only.\nPrivate one-time sign-in verified.\n{"origin":"https://example.com","report":"ok"}'
  expect(answerReplyText(signInContinuation)).toBe(
    "Connexion privée vérifiée (https://example.com).",
  )
  expect(answerReplyText("normal message")).toBeNull()
  const message: ChatMessage = {
    info: { id: "m1", role: "user", time: { created: 1_000 } },
    parts: [{ type: "text", text: continuation("approuvé une fois") }],
  }
  // The transcript, read-aloud and teach see the clean answer only — never
  // the marker, the rules or the JSON payload.
  expect(visibleText(message)).toBe(
    "Réponse du tableau de bord : approuvé une fois.",
  )
  const bubbles = visibleMessages([message])
  expect(bubbles).toHaveLength(1)
  expect(bubbles[0]?.text).toBe(
    "Réponse du tableau de bord : approuvé une fois.",
  )
  // A user message whose first part is other text is untouched.
  const plain: ChatMessage = {
    info: { id: "m2", role: "user", time: { created: 2_000 } },
    parts: [{ type: "text", text: "plain words" }],
  }
  expect(visibleText(plain)).toBe("plain words")
})

test("modelActivity keeps the orb through the send-to-reply gap", () => {
  const running = {
    phase: "running" as const,
    sending: false,
    status: { type: "idle" },
  }
  const sent: ChatMessage[] = [
    { info: { role: "user", time: { created: 1_000 } } },
  ]
  // Fresh user message with no assistant reply yet: the turn is in flight.
  expect(modelActivity({ ...running, messages: sent, now: 5_000 })).toBe(
    "working",
  )
  // Stale unanswered request: stop claiming activity.
  expect(modelActivity({ ...running, messages: sent, now: 20_000 })).toBe(
    "done",
  )
  // Completed reply ends the turn.
  expect(
    modelActivity({
      ...running,
      messages: [
        ...sent,
        {
          info: {
            role: "assistant",
            time: { created: 2_000, completed: 3_000 },
          },
        },
      ],
      now: 5_000,
    }),
  ).toBe("done")
  // In-flight assistant reply still reads as working.
  expect(
    modelActivity({
      ...running,
      messages: [
        ...sent,
        { info: { role: "assistant", time: { created: 4_000 } } },
      ],
      now: 5_000,
    }),
  ).toBe("working")
  // Freshly accepted local receipt bridges the gap before SSE/tick catches up.
  expect(
    modelActivity({
      ...running,
      messages: [],
      pendingSentAt: 1_000,
      now: 5_000,
    }),
  ).toBe("working")
  expect(
    modelActivity({
      ...running,
      messages: [],
      pendingSentAt: 1_000,
      now: 20_000,
    }),
  ).toBe("done")
  // A sleeping desktop never claims activity.
  expect(
    modelActivity({
      phase: "sleeping",
      sending: false,
      messages: sent,
      now: 5_000,
    }),
  ).toBeNull()
})

test("chatLinkOpensExternally picks absolute web links only", () => {
  expect(chatLinkOpensExternally("https://example.com/docs")).toBe(true)
  expect(chatLinkOpensExternally("http://example.com/x?a=1")).toBe(true)
  expect(chatLinkOpensExternally("//cdn.example.com/lib.js")).toBe(true)
  expect(chatLinkOpensExternally("HTTPS://EXAMPLE.COM")).toBe(true)
  expect(chatLinkOpensExternally("mailto:hi@example.com")).toBe(false)
  // served files open in a new tab so the thread is never replaced
  expect(chatLinkOpensExternally("/api/workspace/snapshot/s1/koi.png")).toBe(
    true,
  )
  expect(chatLinkOpensExternally("#project-ref/x")).toBe(false)
  expect(chatLinkOpensExternally("relative/page.html")).toBe(false)
  expect(chatLinkOpensExternally("open-bot://council/r2")).toBe(false)
  expect(chatLinkOpensExternally("")).toBe(false)
  expect(chatLinkOpensExternally(undefined)).toBe(false)
})

test("routes workspace glb paths to the model3d endpoint", () => {
  expect(workspaceModel3dPath("/home/agent/workspace/owl.glb")).toBe(
    "/home/agent/workspace/owl.glb",
  )
  expect(chatImageUrl("/home/agent/workspace/owl.glb")).toBe(
    workspaceModel3dSrc("/home/agent/workspace/owl.glb"),
  )
  expect(chatImageUrl("/home/agent/workspace/owl.png")).toBe(
    "/api/workspace/image?path=%2Fhome%2Fagent%2Fworkspace%2Fowl.png",
  )
  expect(chatImageUrl("https://example.com/mesh.glb")).toBe(
    "https://example.com/mesh.glb",
  )
  expect(chatImageUrl("/api/workspace/snapshot/abc/owl.glb")).toBe(
    "/api/workspace/snapshot/abc/owl.glb",
  )
  expect(chatImageUrl("/api/workspace/snapshot/abc/owl.png")).toBe(
    "/api/workspace/snapshot/abc/owl.png",
  )
})

test("pinMediaUrls swaps only matching workspace targets", () => {
  const media = new Map([
    [
      mediaKey("a1", "/home/agent/workspace/koi.png"),
      "/api/workspace/snapshot/s1/koi.png",
    ],
  ])
  const text =
    "![koi](/home/agent/workspace/koi.png)\n![other](/home/agent/workspace/o.png)"
  expect(pinMediaUrls(text, "a1", media)).toBe(
    "![koi](/api/workspace/snapshot/s1/koi.png)\n![other](/home/agent/workspace/o.png)",
  )
  expect(pinMediaUrls(text, "a2", media)).toBe(text)
  expect(pinMediaUrls(text, "a1", new Map())).toBe(text)
})

test("visibleMessages pins snapshot URLs for text and file parts", () => {
  const media = new Map([
    [
      mediaKey("a1", "/home/agent/workspace/koi.png"),
      "/api/workspace/snapshot/s1/koi.png",
    ],
    [
      mediaKey("a1", "/home/agent/workspace/part.png"),
      "/api/workspace/snapshot/s1/part.png",
    ],
  ])
  const messages = [
    {
      info: { id: "a1", role: "assistant", time: { created: 1, completed: 2 } },
      parts: [
        { type: "text", text: "![koi](/home/agent/workspace/koi.png)" },
        {
          type: "file",
          url: "/home/agent/workspace/part.png",
          mime: "image/png",
        },
      ],
    },
  ]
  const pinned = visibleMessages(messages, media)
  expect(pinned[0]?.text).toContain("/api/workspace/snapshot/s1/koi.png")
  expect(pinned[0]?.images).toEqual(["/api/workspace/snapshot/s1/part.png"])
  const live = visibleMessages(messages)
  expect(live[0]?.text).toContain("/home/agent/workspace/koi.png")
  expect(live[0]?.images).toEqual([
    "/api/workspace/image?path=%2Fhome%2Fagent%2Fworkspace%2Fpart.png",
  ])
})

test("transcriptBubbles keeps pinned URLs through bubble merging", () => {
  const media = new Map([
    [
      mediaKey("a1", "/home/agent/workspace/koi.png"),
      "/api/workspace/snapshot/s1/koi.png",
    ],
  ])
  const messages = [
    { info: { id: "u1", role: "user" }, parts: [{ type: "text", text: "hi" }] },
    {
      info: { id: "a1", role: "assistant", time: { created: 1, completed: 2 } },
      parts: [
        { type: "text", text: "first ![koi](/home/agent/workspace/koi.png)" },
      ],
    },
    {
      info: { id: "a2", role: "assistant", time: { created: 3, completed: 4 } },
      parts: [
        { type: "text", text: "second ![koi](/home/agent/workspace/koi.png)" },
      ],
    },
  ]
  const bubbles = transcriptBubbles(messages, [], media)
  const texts = bubbles.map((entry) => entry.message.text)
  expect(
    texts.some((text) => text.includes("/api/workspace/snapshot/s1/koi.png")),
  ).toBe(true)
  expect(
    texts.some((text) =>
      text.includes("second ![koi](/home/agent/workspace/koi.png)"),
    ),
  ).toBe(true)
})

test("transcriptBubbles tracks each bubble's last raw message id for splitting", () => {
  const messages = [
    { info: { id: "u1", role: "user" }, parts: [{ type: "text", text: "hi" }] },
    {
      info: { id: "a1", role: "assistant", time: { created: 1, completed: 2 } },
      parts: [{ type: "text", text: "first" }],
    },
    {
      info: { id: "a2", role: "assistant", time: { created: 3, completed: 4 } },
      parts: [{ type: "text", text: "second" }],
    },
    {
      info: { id: "u2", role: "user" },
      parts: [{ type: "text", text: "again" }],
    },
  ]
  const bubbles = transcriptBubbles(messages, [])
  // The two assistant messages merge into one burst bubble; its end is a2,
  // not the a1 its `info` still carries.
  expect(bubbles.map((entry) => entry.message.lastMessageId)).toEqual([
    "u1",
    "a2",
    "u2",
  ])
  // A pending receipt bubble has no raw message to split at.
  const pending = transcriptBubbles(messages, [
    { id: "r1", text: "later", status: "sending", sentAt: 10, baseline: 2 },
  ])
  expect(pending[pending.length - 1]?.message.lastMessageId).toBe("")
  expect(pending[pending.length - 1]?.pendingId).toBe("r1")
})

test("transcriptBubbles never renders queued bubbles (the queue lives in its dock)", () => {
  const messages = [
    { info: { id: "u1", role: "user" }, parts: [{ type: "text", text: "hi" }] },
    {
      info: { id: "a1", role: "assistant", time: { created: 1, completed: 2 } },
      parts: [{ type: "text", text: "hello" }],
    },
  ]
  const bubbles = transcriptBubbles(messages, [])
  expect(bubbles).toHaveLength(2)
  expect(bubbles.some((entry) => entry.mark === "queued")).toBe(false)
})

test("transcriptBubbles matches receipts against a windowed transcript", () => {
  // The window starts after two user messages the lazy loader skipped;
  // the receipt baseline is absolute, so only the offset keeps the mark
  // on the bubble the user actually sent.
  const window = [
    {
      info: { id: "u3", role: "user" },
      parts: [{ type: "text", text: "third" }],
    },
    {
      info: { id: "a3", role: "assistant", time: { created: 1, completed: 2 } },
      parts: [{ type: "text", text: "reply" }],
    },
    {
      info: { id: "u4", role: "user" },
      parts: [{ type: "text", text: "fourth" }],
    },
  ]
  const receipt = {
    id: "r1",
    text: "fourth",
    status: "sent" as const,
    sentAt: 10,
    baseline: 3,
  }
  const withOffset = transcriptBubbles(window, [receipt], undefined, 2)
  expect(withOffset.map((entry) => entry.mark)).toEqual([null, null, "sent"])
  // The same window without its offset cannot place the receipt and
  // would render a ghost pending bubble after the real one.
  const noOffset = transcriptBubbles(window, [receipt])
  expect(noOffset).toHaveLength(4)
  expect(noOffset[3]?.pendingId).toBe("r1")
})

test("transcriptBubbles does not duplicate a user message when a council wake lands at the same baseline", () => {
  // Parent had 1 user message (baseline = 1). A council completion wake landed
  // at user index 1 right as the user sent "hello", pushing "hello" to index 2.
  const messages = [
    { info: { id: "u1", role: "user" }, parts: [{ type: "text", text: "run council" }] },
    {
      info: { id: "a1", role: "assistant", time: { created: 1, completed: 2 } },
      parts: [{ type: "text", text: "Started council." }],
    },
    {
      info: { id: "w1", role: "user" },
      parts: [
        {
          type: "text",
          text: "[council: review] All 2 members finished their work.",
        },
      ],
    },
    { info: { id: "u2", role: "user" }, parts: [{ type: "text", text: "hello" }] },
  ]
  const receipt = {
    id: "r-hello",
    text: "hello",
    status: "sent" as const,
    sentAt: 10,
    baseline: 1,
  }
  const entries = transcriptBubbles(messages, [receipt])
  const helloEntries = entries.filter(
    (entry) => entry.message.text.trim() === "hello",
  )
  expect(helloEntries).toHaveLength(1)
  expect(helloEntries[0]?.pendingId).toBeNull()
  expect(helloEntries[0]?.mark).toBe("sent")
})

test("transcriptBubbles matches two identical shifted receipts 1-to-1 and ignores scrolled-off receipts", () => {
  const messages = [
    {
      info: { id: "w1", role: "user" },
      parts: [{ type: "text", text: "[council: c1] All 1 member finished their work." }],
    },
    { info: { id: "u1", role: "user" }, parts: [{ type: "text", text: "ok" }] },
    { info: { id: "u2", role: "user" }, parts: [{ type: "text", text: "ok" }] },
  ]
  const entries = transcriptBubbles(
    messages,
    [
      { id: "r0", text: "ancient", status: "sent", sentAt: 1, baseline: 0 },
      { id: "r1", text: "ok", status: "sent", sentAt: 5, baseline: 2 },
      { id: "r2", text: "ok", status: "sent", sentAt: 6, baseline: 3 },
    ],
    undefined,
    2,
  )
  // r0 (baseline 0 < userOffset 2) scrolled out of window and must not resurrect;
  // r1 and r2 match u1 and u2 1-to-1 with zero pending duplicates.
  expect(entries.filter((e) => e.pendingId !== null)).toHaveLength(0)
  const oks = entries.filter((e) => e.message.text.trim() === "ok")
  expect(oks).toHaveLength(2)
  expect(oks.every((e) => e.mark === "sent")).toBe(true)
})

test("embeds a bare glb path line like a workspace image", () => {
  expect(embedWorkspaceImages("/home/agent/workspace/owl.glb")).toBe(
    "![owl.glb](/home/agent/workspace/owl.glb)",
  )
  expect(embedWorkspaceImages("`/home/agent/workspace/owl.glb`")).toBe(
    "![owl.glb](/home/agent/workspace/owl.glb)",
  )
  expect(embedWorkspaceImages("saved at /home/agent/workspace/owl.glb")).toBe(
    "saved at /home/agent/workspace/owl.glb",
  )
})

test("splits plugin-card blocks out of the message text", () => {
  const text = [
    "Here is the weather:",
    "```plugin-card",
    '{"plugin":"weather-pro","type":"weather-card","data":{"city":"Paris"}}',
    "```",
    "Enjoy!",
  ].join("\n")
  const segments = splitPluginCards(text)
  expect(segments).toHaveLength(3)
  expect(segments[0]).toEqual({ kind: "text", text: "Here is the weather:\n" })
  expect(segments[1]?.kind).toBe("plugin-card")
  if (segments[1]?.kind === "plugin-card") {
    expect(segments[1].block.plugin).toBe("weather-pro")
    expect(segments[1].block.type).toBe("weather-card")
    expect(segments[1].block.data.city).toBe("Paris")
  }
  expect(segments[2]).toEqual({ kind: "text", text: "\nEnjoy!" })
})

test("keeps plain text and malformed cards readable", () => {
  expect(splitPluginCards("just text")).toEqual([
    { kind: "text", text: "just text" },
  ])
  const broken = splitPluginCards("```plugin-card\nnot json\n```")
  expect(broken).toHaveLength(1)
  expect(broken[0]?.kind).toBe("plugin-card")
  if (broken[0]?.kind === "plugin-card") {
    expect(broken[0].block.plugin).toBe("")
    expect(broken[0].block.data).toEqual({})
  }
})

test("detects a dead turn from the provider connect error", () => {
  const messages = [
    { info: { id: "u1", role: "user" }, parts: [{ type: "text", text: "hi" }] },
    {
      info: {
        id: "a1",
        role: "assistant",
        time: { created: 1, completed: 2 },
        error: {
          name: "APIError",
          data: {
            message:
              "Cannot connect to API: Unable to connect. Is the computer able to access the url?",
            isRetryable: true,
          },
        },
      },
      parts: [],
    },
  ]
  const issue = turnError(messages)
  expect(issue?.messageId).toBe("a1")
  expect(issue?.retryable).toBe(true)
})

test("surfaces provider limit rejections instead of a connection drop", () => {
  const issue = turnError([
    {
      info: {
        id: "a6",
        role: "assistant",
        error: {
          name: "APIError",
          data: {
            message:
              "Weekly/Monthly Limit Exhausted. Your limit will reset at 2026-10-10 06:18:27",
            isRetryable: true,
          },
        },
      },
      parts: [],
    },
  ])
  expect(issue?.retryable).toBe(false)
  expect(issue?.detail).toContain("Limit Exhausted")
})

test("ignores completed turns and user-stopped turns", () => {
  expect(
    turnError([
      {
        info: { id: "a2", role: "assistant", error: { name: "Aborted" } },
        parts: [],
      },
    ]),
  ).toBeNull()
  expect(
    turnError([
      {
        info: {
          id: "a3",
          role: "assistant",
          error: { name: "APIError", data: { message: "Aborted by user." } },
        },
        parts: [],
      },
    ]),
  ).toBeNull()
  expect(
    turnError([{ info: { id: "a4", role: "assistant" }, parts: [] }]),
  ).toBeNull()
  expect(
    turnError([
      { info: { id: "u2", role: "user", error: { name: "APIError" } } },
      { info: { id: "a5", role: "assistant" }, parts: [] },
    ]),
  ).toBeNull()
})

test("speakableText keeps prose and drops non-speech content", () => {
  expect(speakableText("Hello world. How are you?")).toBe(
    "Hello world. How are you?",
  )
  expect(speakableText("Look:\n\n```py\nprint('hi')\n```\nDone.")).toBe(
    "Look: Done.",
  )
  expect(speakableText("run `npm test` now")).toBe("run npm test now")
  expect(speakableText("![screen](open-bot://screen)")).toBe("")
  expect(speakableText("Here.\n\n![design](open-bot://preview)")).toBe("Here.")
  expect(speakableText("[docs](https://example.com) page")).toBe("docs page")
  expect(speakableText("![pic](/home/agent/workspace/a.png)")).toBe("")
  expect(speakableText("Here is the tour.\n\n[[ob-tour:openbot.automation]]")).toBe(
    "Here is the tour.",
  )
  expect(speakableText('```plugin-card\n{"plugin":"x"}\n```')).toBe("")
  expect(speakableText("## Heading\n- one\n- two\n> quoted")).toBe(
    "Heading one two quoted",
  )
  expect(
    speakableText(
      'Scheduled for *"9:00 AM Eastern"* and _tomorrow_.\n---\nKeep 2 * 3 and snake_case_var.',
    ),
  ).toBe('Scheduled for "9:00 AM Eastern" and tomorrow. Keep 2 * 3 and snake_case_var.')
  expect(speakableText("a\n\nb").length).toBeGreaterThan(0)
})

test("a preview marker embeds the latest page and strips the url", () => {
  expect(splitPreview("Look.\n\n![design](open-bot://preview/about)")).toEqual({
    text: "Look.",
    preview: true,
    path: "/about",
  })
  expect(splitPreview("see open-bot://other")).toEqual({
    text: "see open-bot://other",
    preview: false,
    path: "",
  })
  const bubbles = visibleMessages([
    {
      info: { role: "assistant" },
      parts: [{ type: "text", text: "First.\n\nopen-bot://preview" }],
    },
    {
      info: { role: "assistant" },
      parts: [{ type: "text", text: "![site](open-bot://preview/pricing)" }],
    },
  ])
  expect(bubbles[0]?.preview).toBe(true)
  expect(bubbles[0]?.text).not.toContain("open-bot://preview")
  expect(bubbles[1]?.previewPath).toBe("/pricing")
  expect(showLivePreview({ preview: true, isLast: false })).toBe(false)
  expect(showLivePreview({ preview: true, isLast: true })).toBe(true)
  expect(previewFrameSrc("/api/preview/frame/tok/", "/pricing")).toBe(
    "/api/preview/frame/tok/pricing",
  )
  expect(previewFrameSrc("https://evil.example/", "/")).toBe("")
})

test("a council marker names the team and strips the url", () => {
  expect(
    splitCouncil(
      "Started the team.\n\n![council: auth-review](open-bot://council/auth-review)",
    ),
  ).toEqual({
    text: "Started the team.",
    council: "auth-review",
    councils: ["auth-review"],
  })
  expect(
    splitCouncil("[council: auth-review](open-bot://council/auth-review)"),
  ).toEqual({
    text: "",
    council: "auth-review",
    councils: ["auth-review"],
  })
  expect(splitCouncil("Team on it.\n\nopen-bot://council/auth-review")).toEqual(
    {
      text: "Team on it.",
      council: "auth-review",
      councils: ["auth-review"],
    },
  )
  // inline mentions without an image/link wrapper stay untouched
  expect(splitCouncil("inline open-bot://council/auth-review text")).toEqual({
    text: "inline open-bot://council/auth-review text",
    council: "",
    councils: [],
  })
  expect(splitCouncil("see open-bot://council/")).toEqual({
    text: "see open-bot://council/",
    council: "",
    councils: [],
  })
  expect(splitCouncil("plain text")).toEqual({
    text: "plain text",
    council: "",
    councils: [],
  })
  const bubbles = visibleMessages([
    {
      info: { role: "assistant" },
      parts: [
        {
          type: "text",
          text: "Team is on it.\n\n![council: r2](open-bot://council/r2)",
        },
      ],
    },
  ])
  expect(bubbles[0]?.council).toBe("r2")
  expect(bubbles[0]?.text).toBe("Team is on it.")
  // a bubble that is only the marker still renders, so the button exists
  const bare = visibleMessages([
    {
      info: { role: "assistant" },
      parts: [{ type: "text", text: "![council: r2](open-bot://council/r2)" }],
    },
  ])
  expect(bare).toHaveLength(1)
  expect(bare[0]?.text).toBe("")
  // speakable text drops the marker
  expect(
    speakableText("Team on it.\n\n![council: r2](open-bot://council/r2)"),
  ).toBe("Team on it.")
})

test("one reply can announce several councils at once", () => {
  const split = splitCouncil(
    "Two teams are on it.\n\n![council: auth-review](open-bot://council/auth-review)\n![council: perf-review](open-bot://council/perf-review)\n![council: auth-review](open-bot://council/auth-review)",
  )
  expect(split.text).toBe("Two teams are on it.")
  expect(split.council).toBe("auth-review")
  // both teams survive, in reply order, the repeat deduped
  expect(split.councils).toEqual(["auth-review", "perf-review"])
  const bubbles = visibleMessages([
    {
      info: { role: "assistant" },
      parts: [
        {
          type: "text",
          text: "Two teams.\n\n![council: auth-review](open-bot://council/auth-review)\n![council: perf-review](open-bot://council/perf-review)",
        },
      ],
    },
  ])
  expect(bubbles[0]?.councils).toEqual(["auth-review", "perf-review"])
})

test("user-role wakes quoting assistant markers never hijack handoff, preview, or council markers", () => {
  const bubbles = visibleMessages([
    {
      info: { id: "u_wake", role: "user" },
      parts: [
        {
          type: "text",
          text: '[council: auth-review] Member ses_1 went idle without a completion receipt — its last turn was aborted. Emitted at 2026-12-18T05:59:20.203Z. The council is still working, so this is not the completion wake. Do not start a replacement writer.\n\nLast reply:\n![screen](open-bot://screen)\n![preview](open-bot://preview/app)\n![council: nested](open-bot://council/nested)',
        },
      ],
    },
  ])
  expect(bubbles).toHaveLength(1)
  expect(bubbles[0]?.handoff).toBe(false)
  expect(bubbles[0]?.preview).toBe(false)
  expect(bubbles[0]?.council).toBe("")
  expect(bubbles[0]?.councils).toEqual([])

  // `[cron-result:...]` rows land as `role: "user"` before mergeVisible promotes
  // them to assistant bubbles — their preview/council markers must survive.
  const cronBubbles = threadBubbles([
    {
      info: { id: "c_res", role: "user" },
      parts: [
        {
          type: "text",
          text: "[cron-result: daily]\n\nAll green.\n\n![site](open-bot://preview/report)\n![council: daily-audit](open-bot://council/daily-audit)",
        },
      ],
    },
  ])
  expect(cronBubbles).toHaveLength(1)
  expect(cronBubbles[0]?.info?.role).toBe("assistant")
  expect(cronBubbles[0]?.rendererExcluded).toBe(true)
  expect(cronBubbles[0]?.preview).toBe(true)
  expect(cronBubbles[0]?.previewPath).toBe("/report")
  expect(cronBubbles[0]?.council).toBe("daily-audit")
  expect(cronBubbles[0]?.councils).toEqual(["daily-audit"])
  expect(cronBubbles[0]?.text).toBe("All green.")
})

test("applyMessageDelta upserts message info and parts", () => {
  const base = [
    {
      info: { id: "msg_1", role: "user" },
      parts: [{ id: "p1", type: "text", text: "hi" }],
    },
  ]
  // new assistant message appends
  const grown = applyMessageDelta(base, {
    type: "message.updated",
    properties: {
      info: { id: "msg_2", role: "assistant", time: { created: 2 } },
    },
  })
  expect(grown?.length).toBe(2)
  expect(grown?.[1].info?.id).toBe("msg_2")
  // info update replaces in place, keeps parts
  const updated = applyMessageDelta(grown ?? [], {
    type: "message.updated",
    properties: {
      info: {
        id: "msg_2",
        role: "assistant",
        time: { created: 2, completed: 9 },
      },
    },
  })
  expect(updated?.[1].info?.time?.completed).toBe(9)
  // part upsert: append then replace by id
  const appended = applyMessageDelta(updated ?? [], {
    type: "message.part.updated",
    properties: {
      part: { id: "p2", messageID: "msg_2", type: "text", text: "hel" },
    },
  })
  expect(appended?.[1].parts?.length).toBe(1)
  const replaced = applyMessageDelta(appended ?? [], {
    type: "message.part.updated",
    properties: {
      part: { id: "p2", messageID: "msg_2", type: "text", text: "hello" },
    },
  })
  expect(replaced?.[1].parts?.[0].text).toBe("hello")
  // unknown message id → refetch signal
  const unknown = applyMessageDelta(base, {
    type: "message.part.updated",
    properties: {
      part: { id: "px", messageID: "msg_404", type: "text", text: "x" },
    },
  })
  expect(unknown).toBeNull()
  // missing ids → refetch signal
  expect(
    applyMessageDelta(base, {
      type: "message.part.updated",
      properties: { part: { type: "text" } },
    }),
  ).toBeNull()
  expect(
    applyMessageDelta(base, { type: "message.updated", properties: {} }),
  ).toBeNull()
})

test("applyMessageDelta no-ops on identical info and untouched messages", () => {
  const info = { id: "msg_1", role: "user" }
  const base = [{ info, parts: [] }]
  expect(
    applyMessageDelta(base, { type: "message.updated", properties: { info } }),
  ).toBe(base)
  expect(
    applyMessageDelta(base, {
      type: "session.idle",
      properties: { sessionID: "s1" },
    }),
  ).toBeNull()
})

test("agentFilePath resolves every disk spelling an agent emits", () => {
  expect(agentFilePath("/home/agent/workspace/report.pdf")).toBe(
    "/home/agent/workspace/report.pdf",
  )
  expect(agentFilePath("file:///home/agent/workspace/report.pdf")).toBe(
    "/home/agent/workspace/report.pdf",
  )
  expect(agentFilePath("file://localhost/home/agent/notes.md")).toBe(
    "/home/agent/notes.md",
  )
  expect(agentFilePath("~/projects/site/src/app.ts")).toBe(
    "/home/agent/projects/site/src/app.ts",
  )
  expect(agentFilePath("/home/agent/projects/site/src/app.ts:42")).toBe(
    "/home/agent/projects/site/src/app.ts",
  )
  expect(agentFilePath("/home/agent/workspace/notes.md#L10")).toBe(
    "/home/agent/workspace/notes.md",
  )
  expect(agentFilePath("sub/notes.txt")).toBe(
    "/home/agent/workspace/sub/notes.txt",
  )
  expect(agentFilePath("./notes.txt")).toBe("/home/agent/workspace/notes.txt")
  expect(agentFilePath("../projects/site/x.csv")).toBe(
    "/home/agent/projects/site/x.csv",
  )
  expect(agentFilePath("/home/agent/workspace/r%C3%A9sum%C3%A9.pdf")).toBe(
    "/home/agent/workspace/résumé.pdf",
  )
})

test("agentFilePath refuses escapes, secrets, and non-file targets", () => {
  expect(agentFilePath("/etc/passwd")).toBeNull()
  expect(agentFilePath("/home/agent/../etc/passwd")).toBeNull()
  expect(agentFilePath("../../etc/passwd")).toBeNull()
  expect(agentFilePath("/home/agent/.ssh/id_rsa.pub")).toBeNull()
  expect(agentFilePath("/home/agent/.config/open-bot/token.txt")).toBeNull()
  expect(agentFilePath("/home/agent/workspace/.env")).toBeNull()
  expect(agentFilePath("/home/agent/workspace/key.pem")).toBeNull()
  expect(agentFilePath("https://example.com/report.pdf")).toBeNull()
  expect(agentFilePath("/api/workspace/snapshot/s1/koi.png")).toBeNull()
  expect(agentFilePath("#section")).toBeNull()
  expect(agentFilePath("")).toBeNull()
  expect(agentFilePath("/home/agent/workspace/tool.exe")).toBeNull()
})

test("chatLinkUrl routes disk links to a viewable file URL", () => {
  expect(chatLinkUrl("/home/agent/workspace/report.pdf")).toBe(
    workspaceFileSrc("/home/agent/workspace/report.pdf"),
  )
  expect(chatLinkUrl("file:///home/agent/notes.md")).toBe(
    workspaceFileSrc("/home/agent/notes.md"),
  )
  // workspace media keeps its specialized (magic-checked) endpoints
  expect(chatLinkUrl("/home/agent/workspace/koi.png")).toBe(
    "/api/workspace/image?path=%2Fhome%2Fagent%2Fworkspace%2Fkoi.png",
  )
  expect(chatLinkUrl("/home/agent/projects/site/shot.png")).toBe(
    workspaceFileSrc("/home/agent/projects/site/shot.png"),
  )
  expect(chatLinkUrl("https://example.com/docs")).toBeNull()
  expect(chatLinkUrl("/api/workspace/snapshot/s1/koi.png")).toBeNull()
  expect(chatLinkUrl("relative/page.html")).toBeNull()
})

test("disk file links open like external links, dashboard routes do not", () => {
  expect(
    chatLinkOpensExternally(
      "/api/workspace/file?path=%2Fhome%2Fagent%2Freport.pdf",
    ),
  ).toBe(true)
  expect(chatLinkOpensExternally("/api/workspace/snapshot/s1/koi.png")).toBe(
    true,
  )
  expect(chatLinkOpensExternally("/chat")).toBe(false)
})

test("embeds and images cover svg, outside-workspace, and bare files", () => {
  expect(chatImageUrl("/home/agent/workspace/pic.svg")).toBe(
    workspaceFileSrc("/home/agent/workspace/pic.svg"),
  )
  expect(chatImageUrl("/home/agent/projects/site/shot.png")).toBe(
    workspaceFileSrc("/home/agent/projects/site/shot.png"),
  )
  expect(embedWorkspaceImages("/home/agent/workspace/clip.mp4")).toBe(
    "![clip.mp4](/home/agent/workspace/clip.mp4)",
  )
  expect(embedWorkspaceImages("/home/agent/workspace/report.pdf")).toBe(
    "[report.pdf](/home/agent/workspace/report.pdf)",
  )
  expect(embedWorkspaceImages("`/home/agent/notes.md`")).toBe(
    "[notes.md](/home/agent/notes.md)",
  )
})

test("findAgentFilePaths locates bare paths in prose", () => {
  const text =
    "Saved /home/agent/workspace/report.pdf, see ~/notes.md and file:///home/agent/x.csv."
  const hits = findAgentFilePaths(text)
  expect(hits.map((hit) => hit.path)).toEqual([
    "/home/agent/workspace/report.pdf",
    "/home/agent/notes.md",
    "/home/agent/x.csv",
  ])
  expect(text.slice(hits[0]?.start, hits[0]?.end)).toBe(
    "/home/agent/workspace/report.pdf",
  )
  expect(findAgentFilePaths("no paths here")).toEqual([])
  expect(findAgentFilePaths("escape /home/agent/../etc/passwd")).toEqual([])
})

function memoryStorage() {
  const map = new Map<string, string>()
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value)
    },
    removeItem: (key: string) => {
      map.delete(key)
    },
    dump: () => Object.fromEntries(map.entries()),
  }
}

test("handoffStamp uses the stable handoff message id across burst merges and pagination", () => {
  const handoffMsg: ChatMessage = {
    info: { id: "msg_handoff", role: "assistant", time: { created: 2000 } },
    parts: [
      {
        type: "text",
        text: "Sign in on the screen.\n\n![screen](open-bot://screen)",
      },
    ],
  }
  const earlierMsg: ChatMessage = {
    info: { id: "msg_earlier", role: "assistant", time: { created: 1000 } },
    parts: [{ type: "text", text: "Checking the account first." }],
  }
  const followUpMsg: ChatMessage = {
    info: { id: "msg_after", role: "assistant", time: { created: 3000 } },
    parts: [{ type: "text", text: "Take your time." }],
  }

  const standalone = transcriptBubbles([handoffMsg], [])
  const mergedWithEarlier = transcriptBubbles([earlierMsg, handoffMsg], [])
  const mergedWithBoth = transcriptBubbles(
    [earlierMsg, handoffMsg, followUpMsg],
    [],
  )

  expect(lastHandoffStamp(standalone)).toBe("id:msg_handoff")
  expect(lastHandoffStamp(mergedWithEarlier)).toBe("id:msg_handoff")
  expect(lastHandoffStamp(mergedWithBoth)).toBe("id:msg_handoff")

  // Legacy `${sentAt}:${text.slice(0, 80)}` stamps saved before this change still match.
  const bubble = standalone[0]!.message
  expect(matchesHandoffStamp("id:msg_handoff", bubble)).toBe(true)
  expect(matchesHandoffStamp(legacyHandoffStamp(bubble), bubble)).toBe(true)
  expect(matchesHandoffStamp("id:other", bubble)).toBe(false)
})

test("resolveScreenOutcome marks handoffs done once the user replies, but ignores automatic council wakes", () => {
  const handoffMsg: ChatMessage = {
    info: { id: "msg_h", role: "assistant", time: { created: 1000 } },
    parts: [
      { type: "text", text: "Log in please.\n\n![screen](open-bot://screen)" },
    ],
  }
  const councilWake: ChatMessage = {
    info: { id: "msg_wake", role: "user", time: { created: 2000 } },
    parts: [
      {
        type: "text",
        text: '[council: auth-review] Member ses_1 went idle without a completion receipt — its last turn finished. Emitted at 2026-12-18T05:59:20.203Z. The council is still working, so this is not the completion wake. Do not start a replacement writer.',
      },
    ],
  }
  const doneReply: ChatMessage = {
    info: { id: "msg_done", role: "user", time: { created: 3000 } },
    parts: [{ type: "text", text: SCREEN_DONE_PROMPT }],
  }
  const plainReply: ChatMessage = {
    info: { id: "msg_user", role: "user", time: { created: 3000 } },
    parts: [{ type: "text", text: "C'est bon, continue." }],
  }

  // Automatic wake alone does not resolve the handoff.
  const withWake = transcriptBubbles([handoffMsg, councilWake], [])
  expect(isHandoffResolvedByTranscript(withWake, 0)).toBe(false)
  expect(
    resolveScreenOutcome({
      bubbles: withWake,
      index: 0,
      lastHandoff: 0,
      stored: null,
    }),
  ).toBe("none")
  expect(
    resolveScreenOutcome({
      bubbles: withWake,
      index: 0,
      lastHandoff: 0,
      stored: { stamp: "id:msg_h", kind: "later" },
    }),
  ).toBe("later")

  // Automatic notices never stand in for the owner's reply.
  for (const text of [
    pluginDeliveryPrompt("cadcraft"),
    "[screen] Bounded screen wait timed out without a free slot. Emitted at 2026-12-19T18:10:52.178Z. Retry with ob-thread screen ses_1 --ensure --wait 60 once another thread finishes.",
    "[secret request] sr_3f2504e0-4f89-41d3-9a0c-0305e82c3301: accepted. Emitted at 2026-12-19T18:10:52.178Z. Continue the task. Acceptance does not confirm deployment completion.",
  ]) {
    const withNotice = transcriptBubbles(
      [
        handoffMsg,
        {
          info: { id: "msg_notice", role: "user", time: { created: 2000 } },
          parts: [{ type: "text", text }],
        } as ChatMessage,
      ],
      [],
    )
    expect(isHandoffResolvedByTranscript(withNotice, 0)).toBe(false)
    expect(
      resolveScreenOutcome({
        bubbles: withNotice,
        index: 0,
        lastHandoff: 0,
        stored: { stamp: "id:msg_h", kind: "later" },
      }),
    ).toBe("later")
  }

  // SCREEN_DONE_PROMPT resolves to "done" even with no stored outcome (reload / new tab).
  const withDone = transcriptBubbles([handoffMsg, doneReply], [])
  expect(isHandoffResolvedByTranscript(withDone, 0)).toBe(true)
  expect(
    resolveScreenOutcome({
      bubbles: withDone,
      index: 0,
      lastHandoff: 0,
      stored: null,
    }),
  ).toBe("done")

  // Any normal user reply also resolves a stale "later" outcome to "done".
  const withReply = transcriptBubbles([handoffMsg, plainReply], [])
  expect(
    resolveScreenOutcome({
      bubbles: withReply,
      index: 0,
      lastHandoff: 0,
      stored: { stamp: handoffStamp(withReply[0]!.message), kind: "later" },
    }),
  ).toBe("done")
})

test("screen outcomes persist in localStorage and migrate legacy sessionStorage keys", () => {
  const local = memoryStorage()
  const session = memoryStorage()

  saveScreenOutcome("ses_1", { stamp: "id:msg_1", kind: "later" }, local, session)
  expect(readScreenOutcome("ses_1", local, memoryStorage())).toEqual({
    stamp: "id:msg_1",
    kind: "later",
  })

  // Migrate an existing sessionStorage outcome into localStorage.
  const local2 = memoryStorage()
  const session2 = memoryStorage()
  session2.setItem("ob-screen-outcome:ses_2", "done|1000:hello")
  expect(readScreenOutcome("ses_2", local2, session2)).toEqual({
    stamp: "1000:hello",
    kind: "done",
  })
  expect(local2.getItem("ob-screen-outcome:ses_2")).toBe("done|1000:hello")
  expect(session2.getItem("ob-screen-outcome:ses_2")).toBeNull()

  // Migrate a legacy ob-screen-dismiss key as "done".
  const local3 = memoryStorage()
  const session3 = memoryStorage()
  session3.setItem("ob-screen-dismiss:ses_3", "1000:legacy")
  expect(readScreenOutcome("ses_3", local3, session3)).toEqual({
    stamp: "1000:legacy",
    kind: "done",
  })
  expect(local3.getItem("ob-screen-outcome:ses_3")).toBe("done|1000:legacy")

  // removeScreenOutcome clears both stores.
  removeScreenOutcome("ses_1", local, session)
  expect(readScreenOutcome("ses_1", local, session)).toBeNull()
})
