import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { afterAll, afterEach, expect, test } from "bun:test"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { reviewedMessage } from "./thread-queue"
import { useMessageReview } from "./middleware-review"
import { trustedClick } from "./test-trusted"

const ownDom = !GlobalRegistrator.isRegistered
if (ownDom) GlobalRegistrator.register({ url: "http://localhost/" })
;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
afterAll(async () => { if (ownDom) await GlobalRegistrator.unregister() })
const originalFetch = globalThis.fetch
afterEach(() => { globalThis.fetch = originalFetch })

const proposal = {
  code: "middleware_review", error: "Review required", token: "opaque-token",
  original: "draft", text: "revised", reasons: ["Formatting"],
}
const challenge = () => Response.json(proposal, { status: 409 })
const body = JSON.stringify({ text: "draft", files: [{ name: "file.txt" }] })
const guard = { current: () => true, validate: () => null, review: async () => true }

function serve(...responses: Response[]) {
  const calls: RequestInit[] = []
  globalThis.fetch = (async (_url: unknown, init: RequestInit) => {
    calls.push(init)
    return responses.shift()!
  }) as typeof fetch
  return calls
}

for (const [method, path] of [
  ["POST", "/api/opencode/session/a/prompt_async"],
  ["POST", "/api/thread-queue/a"],
  ["PATCH", "/api/thread-queue/a/1"],
] as const) {
  test(`${method} ${path} replays only the original request with approval`, async () => {
    const calls = serve(challenge(), Response.json({ ok: true }))
    const result = await reviewedMessage(path, { method, body }, "draft", guard)
    expect(result).toEqual({ data: { ok: true }, text: "revised" })
    expect(calls).toHaveLength(2)
    expect(calls[0]).toEqual({ method, body, headers: { "content-type": "application/json" } })
    expect(calls[1]).toEqual({ method, body, headers: {
      "content-type": "application/json", "x-open-bot-message-approval": proposal.token,
    } })
  })
}

test("second challenge stops; middleware refusal preserves the reason", async () => {
  const send = () => reviewedMessage("/queue", { method: "PATCH", body }, "draft", guard)
  const retry = serve(challenge(), challenge())
  await expect(send()).rejects.toThrow("Review required")
  expect(retry).toHaveLength(2)
  const refused = serve(Response.json({ code: "middleware_cancelled", error: "Policy reason" }, { status: 422 }))
  await expect(send()).rejects.toThrow("Policy reason")
  expect(refused).toHaveLength(1)
})

test("approval rechecks the proposed text and visit", async () => {
  const calls = serve(challenge(), challenge())
  const request = { method: "POST", body } as const
  await expect(reviewedMessage("/send", request, "draft", {
    ...guard, validate: text => text === "revised" ? "Blocked" : null,
  })).rejects.toThrow("Blocked")
  let current = true
  expect(await reviewedMessage("/send", request, "draft", {
    ...guard, current: () => current, review: async () => { current = false; return true },
  })).toBeNull()
  expect(calls).toHaveLength(2)
})

for (const action of ["cancel", "switch", "approve"]) {
  test(`accessible review: ${action}`, async () => {
    const root = createRoot(document.body.appendChild(document.createElement("div")))
    const calls = serve(challenge(), Response.json({}))
    let result: ReturnType<typeof reviewedMessage> | undefined
    function Host({ id }: { id: string }) {
      const review = useMessageReview(id, () => null, false)
      return <><button id="send" onClick={() => {
        result = reviewedMessage("/send", { method: "POST", body }, "draft", review.guard())
      }}>Send</button>{review.dialog}</>
    }
    try {
      await act(async () => root.render(<Host id="a" />))
      await act(async () => document.getElementById("send")!.click())
      const dialog = document.querySelector('[role="dialog"][aria-label="Review message"]')!
      expect(dialog.textContent).toContain("Formatting")
      expect(dialog.textContent).toContain("draft")
      expect(dialog.textContent).toContain("revised")
      expect(dialog.textContent).not.toContain(proposal.token)
      expect(calls).toHaveLength(1)
      await act(async () => {
        if (action === "switch") root.render(<Host id="b" />)
        else trustedClick(dialog.querySelectorAll("button")[action === "approve" ? 1 : 0]!)
      })
      expect(Boolean(await result)).toBe(action === "approve")
      expect(calls).toHaveLength(action === "approve" ? 2 : 1)
    } finally {
      await act(async () => root.unmount())
    }
  })
}
