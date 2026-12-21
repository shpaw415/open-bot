import { expect, test } from "bun:test"
import {
  continuationOf,
  findConversation,
  handoffOf,
  replyFingerprint,
  resentOf,
  type Turn,
  threadMessages,
  threadTurns,
  turnOf,
} from "./conversation"

const system = { role: "system", content: "s" }
const user = (content: unknown) => ({ role: "user", content })
const assistant = (content: string) => ({ role: "assistant", content })

test("a turn is identified by its role, words and image bytes", () => {
  expect(turnOf(system)).toBeNull()
  expect(turnOf({ role: "tool", content: "result" })).toBeNull()
  expect(turnOf(user(""))).toBeNull()
  expect(turnOf(user("   "))).toBeNull()
  expect(turnOf({ role: "user", content: [] })).toBeNull()
  const a = turnOf(user("hello"))
  expect(a?.role).toBe("user")
  // Words are compared loosely; wording is not.
  expect(turnOf(user("  hello\n "))?.fp).toBe(a?.fp)
  expect(turnOf(user("hello!"))?.fp).not.toBe(a?.fp)
  expect(turnOf(user([{ type: "text", text: "hello" }]))?.fp).toBe(a?.fp)
  expect(turnOf(user("hello"))?.fp).not.toBe(
    turnOf(assistant("hello"))?.fp ?? null,
  )
  // The same image is the same turn; another one is not.
  const image = (data: string) => ({
    type: "image_url",
    image_url: { url: `data:image/png;base64,${data}` },
  })
  expect(turnOf(user([image("AAA")]))?.fp).toBe(
    turnOf(user([image("AAA")]))?.fp,
  )
  expect(turnOf(user([image("AAA")]))?.fp).not.toBe(
    turnOf(user([image("AAB")]))?.fp,
  )
})

test("the thread is its user and assistant turns, in order, with their messages", () => {
  const thread = threadMessages([
    system,
    user("one"),
    assistant("two"),
    { role: "tool", content: "x" },
    user("three"),
  ])
  expect(thread.map((item) => item.turn.role)).toEqual([
    "user",
    "assistant",
    "user",
  ])
  expect(thread[2]?.message).toEqual(user("three"))
  expect(threadTurns("nope")).toEqual([])
  expect(replyFingerprint(" done ")).toBe(turnOf(assistant("done"))?.fp ?? null)
})

// Turn factories that keep the types honest without assertions.
const turn = (role: "user" | "assistant", content: unknown): Turn => {
  const found = turnOf({ role, content })
  if (!found) throw new Error("not a turn")
  return found
}
const fp = (role: "user" | "assistant", content: unknown) =>
  turn(role, content).fp
const held = (...fps: string[]) => ({ turns: fps })
const incoming = (...texts: string[]) =>
  texts.map((text) => ({ turn: turn("user", text), message: user(text) }))
const ready = (turns: string[]) => ({ turns, busy: false, live: true })

test("a conversation is found by the beginning of the thread it holds", () => {
  const one = held(fp("user", "a"), fp("user", "b"))
  const two = held(fp("user", "a"), fp("user", "b"), fp("user", "c"))
  const thread = incoming("a", "b", "c", "d").map((item) => item.turn)
  expect(findConversation([one, two], thread)).toBe(1)
  expect(
    findConversation(
      [one, two],
      incoming("a", "b", "x").map((i) => i.turn),
    ),
  ).toBe(0)
  expect(
    findConversation(
      [one, two],
      incoming("a").map((i) => i.turn),
    ),
  ).toBe(-1)
  expect(
    findConversation(
      [held()],
      incoming("a").map((i) => i.turn),
    ),
  ).toBe(-1)
})

test("only a single new user turn on a live, idle conversation continues it", () => {
  const live = ready([fp("user", "a")])
  expect(continuationOf([live], incoming("a", "b"))).toEqual({
    conversation: 0,
    message: user("b"),
  })
  // Nothing new, more than one new turn, or a reply as the new turn.
  expect(continuationOf([live], incoming("a"))).toBeNull()
  expect(continuationOf([live], incoming("a", "b", "c"))).toBeNull()
  expect(
    continuationOf(
      [live],
      incoming("a").concat([
        { turn: turn("assistant", "b"), message: assistant("b") },
      ]),
    ),
  ).toBeNull()
  // A conversation whose agent is gone, or that is mid-turn, is not one.
  expect(
    continuationOf([{ ...live, live: false }], incoming("a", "b")),
  ).toBeNull()
  expect(
    continuationOf([{ ...live, busy: true }], incoming("a", "b")),
  ).toBeNull()
  // The reply the agent gave counts as held, so the thread after it continues.
  const afterReply = ready([fp("user", "a"), fp("assistant", "reply")])
  const thread = [
    { turn: turn("user", "a"), message: user("a") },
    { turn: turn("assistant", "reply"), message: assistant("reply") },
    { turn: turn("user", "next"), message: user("next") },
  ]
  expect(continuationOf([afterReply], thread)?.message).toEqual(user("next"))
})

test("a thread a live session already holds is a resent turn", () => {
  const thread = (texts: string[]) =>
    texts.map((text, at) => ({
      turn: turnOf({
        role: at % 2 === 0 ? "user" : "assistant",
        content: text,
      }) as Turn,
      message: { role: "user", content: text },
    }))
  const held = thread(["one", "two", "three"])
  const turns = held.map((item) => item.turn.fp)
  // The same thread again: the last user turn is asked for once more.
  expect(resentOf([{ turns, busy: false, live: true }], held)).toEqual({
    conversation: 0,
    message: held.at(-1)?.message,
  })
  // A busy session cannot take it, nor a dead one.
  expect(resentOf([{ turns, busy: true, live: true }], held)).toBeNull()
  expect(resentOf([{ turns, busy: false, live: false }], held)).toBeNull()
  // A thread that grew is a continuation, not a resend; one that
  // differs is another conversation.
  const grown = [...held, ...thread(["four", "five"])]
  expect(resentOf([{ turns, busy: false, live: true }], grown)).toBeNull()
  expect(
    resentOf([{ turns, busy: false, live: true }], thread(["one", "else"])),
  ).toBeNull()
  // An empty thread is nothing to send.
  expect(resentOf([{ turns, busy: false, live: true }], [])).toBeNull()
})

test("handoffs require an idle completed prefix and a reply from the intervening exchange", () => {
  const thread = threadMessages([
    user("a"),
    assistant("done"),
    user("b"),
    assistant("other"),
    user("c"),
  ])
  const prefix = ready(thread.slice(0, 2).map((item) => item.turn.fp))
  expect(handoffOf([prefix], thread)).toEqual({
    conversation: 0,
    after: assistant("done"),
  })
  expect(handoffOf([{ ...prefix, busy: true }], thread)).toBeNull()
  expect(handoffOf([{ ...prefix, live: false }], thread)).toBeNull()
  expect(handoffOf([ready(prefix.turns.slice(0, 1))], thread)).toBeNull()
  expect(
    handoffOf([ready([fp("user", "x"), fp("assistant", "done")])], thread),
  ).toBeNull()
  expect(handoffOf([prefix], thread.slice(0, 3))).toBeNull()
  expect(handoffOf([prefix], thread.slice(0, 4))).toBeNull()
  expect(
    handoffOf(
      [prefix],
      threadMessages([
        user("a"),
        assistant("done"),
        user("b"),
        user("c"),
        user("d"),
      ]),
    ),
  ).toBeNull()
})
