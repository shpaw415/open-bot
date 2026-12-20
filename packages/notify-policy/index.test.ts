import { describe, expect, test } from "bun:test"
import {
  channelAllowed,
  emptyNotifyPolicy,
  isNotifyChannel,
  isNotifyPolicyEmpty,
  isThreadScopedChannel,
  NOTIFY_CHANNEL_SPECS,
  NOTIFY_CHANNELS,
  parseNotifyPolicy,
  validNotifySessionId,
} from "./index"

const deny = (channel: string) => ({
  types: { [channel]: false },
})

describe("notify-policy contract", () => {
  test("every channel has one spec, and the specs name no unknown channel", () => {
    expect(NOTIFY_CHANNEL_SPECS.map((spec) => spec.key).sort()).toEqual(
      [...NOTIFY_CHANNELS].sort(),
    )
    for (const spec of NOTIFY_CHANNEL_SPECS) {
      expect(spec.label.fr.length).toBeGreaterThan(2)
      expect(spec.label.en.length).toBeGreaterThan(2)
      expect(spec.hint.fr.length).toBeGreaterThan(10)
      expect(spec.hint.en.length).toBeGreaterThan(10)
      expect(isThreadScopedChannel(spec.key)).toBe(spec.threadScoped)
    }
  })

  test("the default allows everything, with or without a conversation", () => {
    for (const channel of NOTIFY_CHANNELS) {
      expect(channelAllowed(emptyNotifyPolicy(), channel)).toBe(true)
      expect(channelAllowed(emptyNotifyPolicy(), channel, "ses_1")).toBe(true)
    }
    expect(isNotifyPolicyEmpty(emptyNotifyPolicy())).toBe(true)
    expect(isNotifyPolicyEmpty(deny("reply"))).toBe(false)
  })

  test("a type rule denies its channel everywhere", () => {
    const policy = parseNotifyPolicy({
      types: { reply: false, security: false },
    })
    expect(channelAllowed(policy, "reply")).toBe(false)
    expect(channelAllowed(policy, "reply", "ses_1")).toBe(false)
    expect(channelAllowed(policy, "security")).toBe(false)
    expect(channelAllowed(policy, "question")).toBe(true)
    // Explicitly allowed reads like the default.
    expect(
      channelAllowed(parseNotifyPolicy({ types: { reply: true } }), "reply"),
    ).toBe(true)
  })

  test("a conversation rule beats the type rule in both directions", () => {
    // Muted everywhere, allowed back on one conversation.
    const policy = parseNotifyPolicy({
      types: { reply: false },
      threads: { ses_watch: "allow", ses_other: "mute" },
    })
    expect(channelAllowed(policy, "reply", "ses_watch")).toBe(true)
    expect(channelAllowed(policy, "reply", "ses_other")).toBe(false)
    expect(channelAllowed(policy, "reply", "ses_plain")).toBe(false)
    // Allowed everywhere, muted on one conversation.
    const quiet = parseNotifyPolicy({ threads: { ses_noisy: "mute" } })
    expect(channelAllowed(quiet, "reply", "ses_noisy")).toBe(false)
    expect(channelAllowed(quiet, "question", "ses_noisy")).toBe(false)
    expect(channelAllowed(quiet, "reply", "ses_fine")).toBe(true)
  })

  test("a conversation rule reaches only the channels that can name a conversation", () => {
    const muted = parseNotifyPolicy({ threads: { ses_1: "mute" } })
    const allowed = parseNotifyPolicy({
      types: { security: false },
      threads: { ses_1: "allow" },
    })
    for (const spec of NOTIFY_CHANNEL_SPECS) {
      // Muted conversation: only the thread-scoped channels go quiet.
      expect(channelAllowed(muted, spec.key, "ses_1")).toBe(!spec.threadScoped)
      // Allowed conversation: it lifts the type rule for them alone — the
      // watchdog stays off whatever the conversation says.
      expect(channelAllowed(allowed, spec.key, "ses_1")).toBe(
        spec.threadScoped || spec.key !== "security",
      )
    }
    // Without a conversation the rule is simply not consulted.
    expect(channelAllowed(allowed, "security")).toBe(false)
  })

  test("parsing drops what is not a rule and keeps the rest", () => {
    expect(parseNotifyPolicy(undefined)).toEqual(emptyNotifyPolicy())
    expect(parseNotifyPolicy("reply")).toEqual(emptyNotifyPolicy())
    expect(parseNotifyPolicy([])).toEqual(emptyNotifyPolicy())
    expect(parseNotifyPolicy({ types: "nope", threads: 7 })).toEqual(
      emptyNotifyPolicy(),
    )
    expect(
      parseNotifyPolicy({
        types: { reply: false, unknown: false, security: "yes", cron: null },
        threads: {
          ses_ok: "mute",
          ses_bad: "sometimes",
          "": "allow",
          ses_null: null,
        },
      }),
    ).toEqual({ types: { reply: false }, threads: { ses_ok: "mute" } })
  })

  test("a key that would reach the prototype is neither a conversation nor a rule map entry", () => {
    expect(validNotifySessionId("__proto__")).toBe(false)
    expect(validNotifySessionId("constructor")).toBe(false)
    expect(validNotifySessionId("ses_ok-1_x")).toBe(true)
    expect(validNotifySessionId("ses ok")).toBe(false)
    expect(validNotifySessionId("ses/ok")).toBe(false)
    expect(validNotifySessionId("")).toBe(false)
    expect(validNotifySessionId(`ses_${"x".repeat(200)}`)).toBe(false)
    const parsed = JSON.parse(
      '{"threads":{"__proto__":"mute","ses_real":"allow"},"types":{"__proto__":false}}',
    ) as unknown
    const policy = parseNotifyPolicy(parsed)
    expect(Object.keys(policy.threads)).toEqual(["ses_real"])
    expect(Object.keys(policy.types)).toEqual([])
    expect(({} as { threads?: unknown }).threads).toBeUndefined()
    expect(channelAllowed(policy, "reply", "ses_other")).toBe(true)
  })

  test("channel and id predicates", () => {
    expect(isNotifyChannel("reply")).toBe(true)
    expect(isNotifyChannel("Reply")).toBe(false)
    expect(isNotifyChannel("push")).toBe(false)
    expect(isNotifyChannel(7)).toBe(false)
  })
})
