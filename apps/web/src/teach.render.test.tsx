import { afterAll, expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { act } from "react"
import type { Demonstration } from "./teach"

const ownsDom = !GlobalRegistrator.isRegistered
if (ownsDom) GlobalRegistrator.register({ url: "http://localhost/" })
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
afterAll(async () => {
  if (ownsDom) await GlobalRegistrator.unregister()
})

test("click capture is opt-in, debounced, and stops when discarded", async () => {
  const { createRoot } = await import("react-dom/client")
  const { TeachCapture } = await import("./TeachCapture")
  const div = document.createElement("div")
  document.body.append(div)
  const root = createRoot(div)
  const canvas = document.createElement("canvas")
  const doc = document.implementation.createHTMLDocument()
  doc.body.append(canvas)
  const frame = { current: { contentDocument: doc } as HTMLIFrameElement }
  const target = new EventTarget()
  Object.assign(frame.current, {
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
  })
  const shots: Demonstration[] = []
  const button = (prefix: string) => {
    const item = Array.from(div.querySelectorAll("button")).find((b) =>
      b.textContent?.startsWith(prefix),
    )
    if (!item) throw new Error(prefix)
    return item
  }
  const original = document.createElement.bind(document)
  let pixels = 0
  try {
    await act(async () =>
      root.render(
        <TeachCapture
          frame={frame}
          fr={false}
          onReview={(demo) => shots.push(demo)}
        />,
      ),
    )
    await act(async () => button("Teach").click())
    document.createElement = ((tag: string) => {
      const element = original(tag)
      if (tag === "canvas")
        Object.assign(element, {
          getContext: () => ({
            drawImage: () => {
              pixels++
            },
          }),
          toDataURL: () => "data:image/jpeg;base64,/9j/",
        })
      return element
    }) as typeof document.createElement
    const click = () =>
      canvas.dispatchEvent(new Event("pointerup", { bubbles: true }))
    click()
    await act(async () => {
      await Bun.sleep(600)
    })
    expect(pixels).toBe(0)
    await act(async () => div.querySelector("input")?.click())
    await act(async () => {
      click()
      click()
      await Bun.sleep(650)
    })
    expect(pixels).toBe(1)
    expect(shots).toHaveLength(0)
    click()
    await act(async () => button("Discard").click())
    await act(async () => {
      await Bun.sleep(600)
    })
    expect(pixels).toBe(1)
  } finally {
    document.createElement = original
    await act(async () => root.unmount())
    div.remove()
  }
})

test("review excludes discarded frames, saves template separately and schedules only after filling inputs", async () => {
  const { createRoot } = await import("react-dom/client")
  const { TeachDialog } = await import("./TeachDialog")
  const original = globalThis.fetch
  const calls: { path: string; body: Record<string, unknown> }[] = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input)
    calls.push({ path, body: JSON.parse(String(init?.body)) })
    return Response.json(
      path === "/api/teach"
        ? {
            name: "report",
            description: "Weekly summary",
            body: "Read {{folder}}",
          }
        : { id: "job1", pending: true },
    )
  }) as typeof fetch
  const div = document.createElement("div")
  document.body.append(div)
  const root = createRoot(div)
  const button = (name: string) => {
    const match = Array.from(document.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === name,
    )
    if (!match) throw new Error(`missing ${name}`)
    return match
  }
  try {
    await act(async () =>
      root.render(
        <TeachDialog
          demo={{ source: "Report", frames: ["data:image/jpeg;base64,/9j/"] }}
          sessionId="ses_chat"
          fr={false}
          onClose={() => {}}
        />,
      ),
    )
    await act(async () => button("Remove step 1").click())
    expect(calls).toHaveLength(0)
    await act(async () => button("Draft workflow").click())
    expect(calls[0]?.body.frames).toEqual([])
    expect(button("Schedule with approval").disabled).toBe(true)
    await act(async () => button("Save as new skill").click())
    expect(calls[1]?.body).toMatchObject({
      body: "Read {{folder}}",
      createOnly: true,
    })
    const field = Array.from(document.querySelectorAll("input")).find(
      (i) => i.parentElement?.textContent === "folder",
    )
    if (!field) throw new Error("missing input")
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )?.set?.call(field, "weekly")
      field.dispatchEvent(new Event("input", { bubbles: true }))
    })
    await act(async () => button("Schedule with approval").click())
    expect(calls[2]).toMatchObject({
      path: "/api/teach/schedule",
      body: { mode: "supervised", procedure: "Read weekly" },
    })
    expect(
      document.querySelector('a[href="/automations?job=job1"]'),
    ).not.toBeNull()
  } finally {
    globalThis.fetch = original
    await act(async () => root.unmount())
    div.remove()
  }
})
