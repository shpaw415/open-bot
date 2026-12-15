import { expect, mock, test } from "bun:test"
import {
  buildActionSpace,
  buildQuestions,
  buildState,
  type Decision,
  parseDecision,
  type Snapshot,
} from "./action-space"
import type { AskInput } from "./client"
import { type Act, runNav } from "./loop"
import { adaptiveAsk } from "./vision-policy"
import { DECISION_TIMEOUT_MS, decisionBody, VISION_TIMEOUT_MS } from "./wire"

function page(labels = ["Cancel", "Save"]): Snapshot {
  return {
    url: "https://example.test/edit",
    title: "Editor",
    text: "Edit profile",
    canScrollUp: false,
    canScrollDown: false,
    elements: labels.map((label, i) => ({
      targetId: `btn${i}`,
      label,
      role: "button",
      value: "",
      actionable: true,
      editable: false,
    })),
  }
}

function offer(snapshot = page(), goal = "Click Save") {
  const space = buildActionSpace(snapshot, [])
  return {
    space,
    state: buildState(space, snapshot, [], goal),
    questions: buildQuestions(space, goal, []),
  }
}

const done: Decision = {
  operation: "DONE",
  confidence: 0.95,
  target: null,
  textValue: null,
  quote: null,
  needsUser: 0,
}

test("clean controls skip capture; text providers never capture even for visual goals", async () => {
  const capture = mock(async () => "jpeg")
  const decide = mock(async (_input: AskInput) => done)
  for (const provider of ["cloudflare-clef", "selfhosted-clef"]) {
    await adaptiveAsk(provider, { capture }, decide)(offer())
  }
  for (const provider of ["cloudflare-jev", "laya", undefined]) {
    await adaptiveAsk(
      provider,
      { capture },
      decide,
    )(offer(page([""]), "Click the icon"))
  }
  expect(capture).not.toHaveBeenCalled()
  expect(decide).toHaveBeenCalledTimes(5)
  for (const [input] of decide.mock.calls) {
    expect(input.images).toBeUndefined()
    expect(input.timeout).toBe(DECISION_TIMEOUT_MS)
  }
})

test("ambiguous controls and visual goals go directly to one image request", async () => {
  for (const input of [
    offer(page([])),
    offer(page(["Save", " SAVE "])),
    offer(page(["Save", ""])),
    offer(page(["⚙"])),
    offer({ ...page(), elementsTruncated: true }),
    offer(page(), "Click the blue button"),
    offer(page(), "Choose the top right icon"),
  ]) {
    const decide = mock(async (_input: AskInput) => done)
    await adaptiveAsk(
      "cloudflare-clef",
      { capture: async () => "jpeg" },
      decide,
    )(input)
    expect(decide).toHaveBeenCalledTimes(1)
    expect(decide.mock.calls[0]?.[0].images).toHaveLength(1)
  }
})

for (const provider of ["cloudflare-clef", "selfhosted-clef"]) {
  test(`${provider}: reconsider a weak click before dispatching only the corrected target`, async () => {
    const auth = {
      provider,
      endpoint: "",
      model: "clef",
      apiKey: "",
      gatewayToken: "",
    }
    const acts: Act[] = []
    const driver = {
      probe: async () => page(),
      capture: mock(async () => "jpeg"),
      act: async (act: Act) => {
        acts.push(act)
      },
    }
    const requests: AskInput[] = []
    const ask = adaptiveAsk(provider, driver, async (input, space) => {
      requests.push(input)
      const body = decisionBody(
        auth,
        input.state,
        input.questions,
        input.images,
      )
      const answers = {
        operation: { choice: "CLICK", confidence: body.images ? 0.95 : 0.5 },
        click_target: { choice: body.images ? "2" : "1" },
      }
      if (input.images) {
        expect(body.images).toEqual(
          provider === "cloudflare-clef"
            ? [{ content_type: "image/jpeg", base64: "jpeg" }]
            : ["data:image/jpeg;base64,jpeg"],
        )
      }
      return parseDecision(
        provider === "cloudflare-clef" ? { result: { answers } } : { answers },
        space,
      )
    })
    await runNav({ goal: "Click Save", driver, ask, maxSteps: 1 })
    expect(requests.map((r) => r.timeout)).toEqual([
      DECISION_TIMEOUT_MS,
      VISION_TIMEOUT_MS,
    ])
    expect(requests[1]?.state).toBe(requests[0]?.state)
    expect(JSON.stringify(requests[0]?.questions)).not.toContain(
      "Badge numbers",
    )
    expect(JSON.stringify(requests[1]?.questions)).toContain("Badge numbers")
    expect(driver.capture).toHaveBeenCalledWith([
      { index: "1", targetId: "btn0" },
      { index: "2", targetId: "btn1" },
    ])
    expect(acts).toEqual([{ kind: "click", targetId: "btn1" }])
  })
}

test("blocked escalates once; missing screenshot keeps the original decision", async () => {
  const blocked = { ...done, operation: "BLOCKED" }
  for (const image of [null, "jpeg"]) {
    const capture = mock(async () => image)
    const decide = mock(async (input: AskInput) =>
      input.images ? done : blocked,
    )
    const ask = adaptiveAsk("selfhosted-clef", { capture }, decide)
    expect(await ask(offer())).toBe(image ? done : blocked)
    expect(capture).toHaveBeenCalledTimes(1)
    expect(decide).toHaveBeenCalledTimes(image ? 2 : 1)
  }
})
