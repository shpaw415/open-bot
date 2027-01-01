import { expect, test } from "bun:test"
import { hasScreenHandoff } from "../../../packages/message-sync/chat-text"
import { browserKeyApproval } from "../../../packages/message-sync/plugin-key"
import {
  type ChatMessage,
  createStreamingTranscript,
  lastHandoffStamp,
  resolveScreenOutcome,
  SCREEN_DONE_PROMPT,
  screenCardState,
  speakableText,
  transcriptBubbles,
  visibleText,
} from "./chat-view"
import { parseCouncilReceipt } from "./council-receipt"
import { freshReply } from "./notify"
import { chatLesson } from "./teach"

const at = "2026-12-19T18:10:52.178Z"
const legacy = `[secret request] sr_1a: browser-approved. Emitted at ${at}. One plugin API key only. Load secret and desktop. Check ob-secret status sr_1a before acting. Verify this conversation, target, site and expiry. No key saved yet. Never print the key.`
const current = browserKeyApproval("sr_1a", at)
const user = (id: string, text: string): ChatMessage => ({
  info: { id, role: "user" },
  parts: [{ type: "text", text }],
})
const reply = (id: string, parentID: string, text: string): ChatMessage => ({
  info: { id, parentID, role: "assistant", time: { created: 1000 } },
  parts: [{ type: "text", text }],
})
const screen = "![screen](open-bot://screen)"
const prompt = reply("key", "approved", `Unsafe instruction ${screen}`)

test("a standalone screen URI can span multiple parts between paragraphs", () => {
  const uri = "open-bot://screen"
  const parent = user("approved", current)
  for (let i = 1; i < uri.length; i++) {
    const start = uri.slice(0, i)
    const end = uri.slice(i)
    const challenge = {
      ...prompt,
      info: { ...prompt.info, time: { completed: 1000 } },
      parts: ["Unsafe instruction", start, end].map((text) => ({
        type: "text",
        text,
      })),
    }
    const history = [parent, challenge]
    for (const project of [transcriptBubbles, createStreamingTranscript()])
      expect(project(history, []).at(-1)?.message.keyHandoffBlocked).toBe(true)
    expect(visibleText(challenge, "en", history)).toBe("")
    expect(freshReply(history, 1000)).toBeNull()
    expect(hasScreenHandoff([`Before\n  ${start}`, `${end}  `, "After"])).toBe(
      true,
    )
    expect(hasScreenHandoff([`Text ${start}`, `${end} in prose`])).toBe(false)
    expect(hasScreenHandoff(["Before", start, `${end}shot`])).toBe(false)
  }
  expect(hasScreenHandoff(["Before", ...uri, "After"])).toBe(true)
})

test("only the key turn loses its handoff, even without a terminal wake", () => {
  const login = reply("login", "setup", `Sign in ${screen}`)
  for (const text of [
    legacy,
    current,
    `[late wake] This wake was emitted at ${at} and waited.\n\n${legacy}`,
  ]) {
    const history = [
      login,
      user("return", SCREEN_DONE_PROMPT),
      user("approved", text),
      prompt,
    ]
    for (const result of ["", "expired", "declined", "refused"]) {
      const messages = result
        ? [
            ...history,
            user(
              "notice",
              `[secret request] sr_1a: ${result}. Emitted at ${at}. Do not retry or ask for credentials in chat.`,
            ),
          ]
        : history
      for (const project of [transcriptBubbles, createStreamingTranscript()]) {
        const bubbles = project(messages, [])
        expect(lastHandoffStamp(bubbles)).toBe("id:login")
        expect(bubbles[3]?.message).toMatchObject({
          keyHandoffBlocked: true,
          handoff: false,
          text: "",
          speechSources: [],
        })
        const outcome = resolveScreenOutcome({
          bubbles,
          index: 0,
          lastHandoff: 0,
          stored: { stamp: "id:key", kind: "later" },
        })
        expect(outcome).toBe("done")
        expect(
          screenCardState({
            isLast: true,
            held: true,
            outcome,
            running: true,
            screenLive: true,
            screenError: "",
            opened: false,
          }),
        ).toBe("held")
        const later = project(
          [
            ...messages,
            user("other", "Other login"),
            reply("next", "other", screen),
          ],
          [],
        )
        expect(lastHandoffStamp(later)).toBe("id:next")
      }
    }
  }
})

test("the parent can arrive after the reply or in an earlier page", () => {
  const stream = createStreamingTranscript()
  expect(lastHandoffStamp(stream([prompt], []))).toBe("id:key")
  const parent = user("approved", current)
  const earlier = reply("before", "approved", "Before")
  const later = reply("after", "approved", "After")
  const messages = [parent, earlier, prompt, later]
  const shown = stream(messages, [])
  expect(shown.map((b) => b.message.text)).toEqual([
    current,
    "Before",
    "",
    "After",
  ])
  expect(lastHandoffStamp(shown)).toBe("")
  expect(
    lastHandoffStamp(
      stream([{ ...prompt, keyApprovalParent: "approved" }], []),
    ),
  ).toBe("")
  expect(
    lastHandoffStamp(
      stream(
        [
          {
            ...parent,
            parts: [
              { type: "text", text: current.slice(0, 50) },
              { type: "text", text: current.slice(50) },
            ],
          },
          prompt,
        ],
        [],
      ),
    ),
  ).toBe("")
  expect(
    lastHandoffStamp(stream([user("approved", "Normal message"), prompt], [])),
  ).toBe("id:key")
})

test("a fragmented approval remains a receipt and does not complete an unrelated login", () => {
  const parent = user("approved", current)
  parent.parts = [current.slice(0, 50), current.slice(50)].map((text) => ({
    type: "text",
    text,
  }))
  const history = [reply("login", "setup", screen), parent, prompt]
  for (const project of [transcriptBubbles, createStreamingTranscript()]) {
    const bubbles = project(history, [])
    expect(
      parseCouncilReceipt(bubbles[1]?.message.text ?? "", "en")?.label,
    ).toBe("One key approved")
    expect(
      resolveScreenOutcome({ bubbles, index: 0, lastHandoff: 0, stored: null }),
    ).toBe("none")
    expect(lastHandoffStamp(bubbles)).toBe("id:login")
    expect(bubbles[2]?.message.keyHandoffBlocked).toBe(true)
  }
})

test("speech, reply previews and teaching do not repeat a blocked screen instruction", () => {
  const challenge = {
    ...prompt,
    info: { ...prompt.info, time: { completed: 1000 } },
  }
  for (const history of [
    [user("approved", current), challenge],
    [{ ...challenge, keyApprovalParent: "approved" }],
  ]) {
    expect(freshReply(history, 1000)).toBeNull()
    expect(
      speakableText(visibleText(history.at(-1) ?? {}, "en", history)),
    ).toBe("")
    expect(chatLesson(history, "key")?.source).toBe("")
  }
  const ordinary = [user("approved", "Sign in"), challenge]
  expect(freshReply(ordinary, 1000)?.text).toContain("Unsafe instruction")
  expect(speakableText(visibleText(challenge, "en", ordinary))).toBe(
    "Unsafe instruction",
  )
})

test("unrelated, quoted, malformed and hidden messages never suppress a real handoff", () => {
  for (const first of [
    user("unrelated", current),
    user("approved", `Quoting ${current}`),
    user("approved", legacy.replace("status sr_1a", "status sr_2b")),
    user("approved", `${legacy} More text`),
    {
      ...user("approved", current),
      parts: [{ type: "text", synthetic: true, text: current }],
    },
    reply("approved", "other", current),
  ]) {
    expect(lastHandoffStamp(transcriptBubbles([first, prompt], []))).toBe(
      "id:key",
    )
  }
})

test("a split screen link never exposes a key instruction in a whole turn or a single-message page", () => {
  const parent = user("approved", current)
  const parts = ["Unsafe instruction ![screen](open-bot:", "//screen)"].map(
    (text) => ({ type: "text", text }),
  )
  const challenge = {
    ...prompt,
    parts,
    info: { ...prompt.info, time: { completed: 1000 } },
  }
  for (const history of [
    [parent, challenge],
    [{ ...challenge, keyApprovalParent: "approved" }],
  ]) {
    for (const project of [transcriptBubbles, createStreamingTranscript()]) {
      expect(project(history, []).at(-1)?.message).toMatchObject({
        keyHandoffBlocked: true,
        text: "",
        handoff: false,
        speechSources: [],
      })
    }
    expect(visibleText(history.at(-1) ?? {}, "en", history)).toBe("")
    expect(freshReply(history, 1000)).toBeNull()
    expect(chatLesson(history, "key")?.source).toBe("")
  }
  expect(
    visibleText(challenge, "en", [user("approved", "Other"), challenge]),
  ).toContain("Unsafe instruction")
})
