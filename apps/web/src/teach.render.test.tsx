import { expect, test } from "bun:test"
import { act } from "react"
import type { Demonstration } from "./teach"

import { setupReactDom } from "./test-support/react-dom"

const { createRoot } = await setupReactDom()

test("dismissing an automation suggestion hides only that reply in this thread and tab", async () => {
  const { TeachSuggestion } = await import("./TeachSuggestion")
  const div = document.createElement("div")
  const root = createRoot(div)
  const taught: string[] = []
  const render = (replyId: string, sessionId = "thread", fr = true) =>
    act(async () =>
      root.render(
        <TeachSuggestion
          account="tester"
          sessionId={sessionId}
          replyId={replyId}
          fr={fr}
          onTeach={(id) => taught.push(id)}
        />,
      ),
    )
  try {
    await render("reply-1")
    expect(div.textContent).toContain("Demande répétée · Automatiser ?")
    const close = div.querySelector<HTMLButtonElement>(
      'button[aria-label="Masquer la suggestion d’automatisation"]',
    )
    if (!close) throw new Error("Missing dismiss button")
    await act(async () => close.click())
    expect(div.children).toHaveLength(0)
    expect(taught).toEqual([])

    await render("reply-1", "other", false)
    expect(div.textContent).toContain("Repeated request · Automate this?")
    await render("reply-1")
    expect(div.children).toHaveLength(0)
    await render("reply-2")
    await act(async () => div.querySelector("button")?.click())
    expect(taught).toEqual(["reply-2"])
  } finally {
    await act(async () => root.unmount())
    sessionStorage.removeItem("ob-teach-dismissed:tester:thread")
  }
})

test("click capture is opt-in, debounced and guarded through discard and review", async () => {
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
  let screen = 1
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
          toDataURL: () => `data:image/jpeg;base64,/9j${screen}`,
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
    expect(div.querySelector('[role="status"]')?.textContent).toContain("1/8")
    await act(async () => {
      click()
    })
    await act(async () => button("Discard").click())
    await act(async () => {
      await Bun.sleep(600)
    })
    expect(pixels).toBe(1)
    await act(async () => button("Keep editing").click())
    expect(div.querySelector("ol img")?.getAttribute("alt")).toBe("Step 1")
    await act(async () => button("Capture step").click())
    expect(div.querySelectorAll("ol li")).toHaveLength(1)
    expect(div.querySelector("input")?.checked).toBe(false)
    await act(async () => div.querySelector("input")?.click())
    screen++
    await act(async () => {
      click()
    })
    expect(button("Review").disabled).toBe(true)
    await act(async () => button("Review").click())
    expect(shots).toHaveLength(0)
    await act(async () => {
      await Bun.sleep(600)
    })
    await act(async () => button("Review").click())
    expect(shots[0]?.frames).toEqual([
      "data:image/jpeg;base64,/9j1",
      "data:image/jpeg;base64,/9j2",
    ])
    await act(async () => button("Teach").click())
    expect(div.querySelector("ol")).toBeNull()
    for (screen = 1; screen <= 8; screen++) {
      await act(async () => button("Capture step").click())
    }
    expect(button("Capture step").disabled).toBe(true)
    expect(div.querySelector("input")?.disabled).toBe(true)
    await act(async () => button("Discard").click())
    await act(async () => button("Discard everything").click())
    expect(shots).toHaveLength(1)
    expect(div.querySelector("textarea")).toBeNull()
  } finally {
    document.createElement = original
    await act(async () => root.unmount())
    div.remove()
  }
})

function button(name: string) {
  const match = Array.from(document.querySelectorAll("button")).find(
    (b) => b.textContent?.trim() === name,
  )
  if (!match) throw new Error(`missing ${name}`)
  return match
}

test("review excludes discarded frames, saves template separately and schedules only after filling inputs", async () => {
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
    expect(field.disabled).toBe(true)
    expect(field.value).toBe("weekly")
    expect(calls[2]).toMatchObject({
      path: "/api/teach/schedule",
      body: {
        mode: "supervised",
        procedure: "Read weekly",
        cronExpr: "0 9 * * 1",
      },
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

for (const role of ["admin", "user"] as const) {
  test(`text Teach verifies a native thread pick under team lock (${role})`, async () => {
    const { TeachLauncher } = await import("./TeachLauncher")
    const { resetTeamModeCache } = await import("./team")
    resetTeamModeCache()
    const original = globalThis.fetch
    const me = { id: role, email: "a@example.org", language: "en", role,
      model: { providerID: "codex", modelID: "default" } }
    const model = { providerID: "openrouter", modelID: "vendor/model" }
    const calls: string[] = []
    const posts: unknown[] = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input)
      calls.push(path)
      if (init?.body) posts.push(JSON.parse(String(init.body)))
      if (path === "/api/keys") return Response.json({ team: { mode: "team", lockModelPicker: true, lockWatchdog: false } })
      if (path === "/api/models?passive=1") return Response.json({
        connected: ["codex", "openrouter"],
        models: [me.model, { ...model, variants: [] }, { ...model, providerID: "offline" }],
      })
      if (path === "/api/opencode/session") return Response.json({ id: `ses_${posts.length}` })
      if (path === "/api/thread-model?sessionId=ses_1") return Response.json({ model: me.model })
      if (path === "/api/thread-model?sessionId=ses_2") return Response.json({ model })
      return Response.json({ name: "report", description: "Summary", body: "Read weekly" })
    }) as typeof fetch
    const div = document.createElement("div")
    document.body.append(div)
    const root = createRoot(div)
    try {
      await act(async () => root.render(<TeachLauncher me={me} onScheduled={() => {}} />))
      await act(async () => button("Teach with text").click())
      const source = document.querySelector("textarea")!
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(source, "Report")
        source.dispatchEvent(new Event("input", { bubbles: true }))
      })
      expect(button("Draft workflow").disabled).toBe(true)
      const select = document.querySelector("select")
      if (role === "user") {
        expect(select).toBeNull()
        expect(button("Write manually").disabled).toBe(false)
        expect(calls).toEqual(["/api/keys"])
        return
      }
      if (!select) throw new Error("missing model picker")
      expect(Array.from(select.options, o => o.value)).toEqual(["", "openrouter/vendor/model"])
      await act(async () => {
        select.value = "openrouter/vendor/model"
        select.dispatchEvent(new Event("change", { bubbles: true }))
      })
      await act(async () => button("Draft workflow").click())
      expect(posts).toEqual([{ title: "Teach Mode", model }])
      expect(document.body.textContent).toContain("Model not applied")
      await act(async () => button("Draft workflow").click())
      expect(posts[2]).toMatchObject({ sessionId: "ses_2", action: "draft", source: "Report" })
      expect(calls).not.toContain("/api/model")
    } finally {
      await act(async () => root.unmount())
      div.remove()
      globalThis.fetch = original
      resetTeamModeCache()
    }
  })
}

test("corrected skill survives review and Escape; only revisions receive ordered screenshots", async () => {
  const { TeachDialog } = await import("./TeachDialog")
  const div = document.createElement("div")
  document.body.append(div)
  const root = createRoot(div)
  const original = globalThis.fetch
  let closed = 0
  const frames = ["AA==", "AQ=="].map((x) => `data:image/jpeg;base64,${x}`)
  const calls: Record<string, unknown>[] = []
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body))
    calls.push(body)
    if (body.action === "test")
      return Response.json({ result: "Sample result" })
    if (body.action === "draft")
      return Response.json({
        name: body.correction ? "other" : "report",
        description: "Summary",
        body: body.correction ? "Check totals" : "Read totals",
      })
    return Response.json({ pending: true })
  }) as typeof fetch
  const click = (name: string) => act(async () => button(name).click())
  const pressEscape = () =>
    act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))
    })
  const fill = (selector: string, value: string) =>
    act(async () => {
      const field = document.querySelector<HTMLTextAreaElement>(selector)
      if (!field) throw new Error(selector)
      Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        "value",
      )?.set?.call(field, value)
      field.dispatchEvent(new Event("input", { bubbles: true }))
    })
  try {
    await act(async () =>
      root.render(
        <TeachDialog
          demo={{ source: "Report", frames }}
          sessionId="ses_chat"
          fr={false}
          onClose={() => {
            closed++
          }}
        />,
      ),
    )
    await click("Move step 2 up")
    await click("Draft workflow")
    expect(calls[0]?.frames).toEqual([frames[1], frames[0]])
    await click("Save as new skill")
    await fill('textarea[rows="2"]', "Sample")
    await click("Simulate")
    expect(document.body.textContent).toContain("Sample result")
    await fill("details textarea", "Verify first")
    expect(document.body.textContent).not.toContain("Sample result")
    await click("Back")
    await click("Remove step 1")
    await pressEscape()
    await click("Keep editing")
    await click("Return to draft")
    expect(calls).toHaveLength(3)
    await click("Revise using demonstration")
    expect(calls[3]).toMatchObject({
      frames: [frames[0]],
      correction: "Verify first",
      body: "Read totals",
    })
    await click("Back")
    await click("Return to draft")
    expect(document.querySelector("textarea")?.value).toBe("Check totals")
    await click("Save changes")
    expect(calls[4]).toEqual({
      name: "report",
      previousName: "report",
      description: "Summary",
      body: "Check totals",
    })
    expect(calls[1]?.frames).toBeUndefined()
    expect(calls[2]?.frames).toBeUndefined()
    await fill("textarea", "Local change")
    await click("Close")
    await pressEscape()
    expect(document.querySelector("textarea")?.value).toBe("Local change")
    expect(closed).toBe(0)
    await pressEscape()
    await click("Discard")
    expect(closed).toBe(1)
  } finally {
    globalThis.fetch = original
    await act(async () => root.unmount())
    div.remove()
  }
})

test("touch Teach captures only committed steps on the same authorized frame", async () => {
  const { TeachCapture } = await import("./TeachCapture")
  const div = document.createElement("div")
  document.body.append(div)
  const root = createRoot(div)
  const doc = document.implementation.createHTMLDocument()
  doc.body.append(document.createElement("canvas"))
  const UI = { rfb: {} }
  const frame = {
    current: {
      isConnected: true,
      contentDocument: doc,
      contentWindow: { UI },
    } as unknown as HTMLIFrameElement,
  }
  const original = document.createElement.bind(document)
  let pixels = 0
  let driving = true
  let generation = 0
  const canDrive = () => driving
  let lock = () => {}
  const onLock = (cb: () => void) => {
    lock = cb
    return () => {
      lock = () => {}
    }
  }
  const render = (commits: number, expanded = false) =>
    act(async () => {
      root.render(
        <TeachCapture
          frame={frame}
          fr={false}
          onReview={() => {}}
          mobile={{
            commits,
            expanded,
            active: driving,
            generation,
            onLock,
            canDrive,
            onClose: () => {},
          }}
        />,
      )
    })
  const settle = () =>
    act(async () => {
      await Bun.sleep(620)
    })
  try {
    document.createElement = ((tag: string) => {
      const element = original(tag)
      if (tag === "canvas")
        Object.assign(element, {
          getContext: () => ({ drawImage: () => pixels++ }),
          toDataURL: () => "data:image/jpeg;base64,test",
        })
      return element
    }) as typeof document.createElement
    await render(0, true)
    await act(async () => div.querySelector("input")?.click())
    await render(1)
    UI.rfb = {}
    await settle()
    expect(pixels).toBe(0)
    await render(2)
    driving = false
    await act(async () => lock())
    driving = true
    await settle()
    expect(pixels).toBe(0)
    await render(3)
    generation++
    await render(3)
    await settle()
    expect(pixels).toBe(0)
    await render(4)
    await render(5)
    await settle()
    await render(5, true)
    expect(pixels).toBe(1)
    expect(div.querySelectorAll("ol li")).toHaveLength(1)
  } finally {
    document.createElement = original
    await act(async () => root.unmount())
    div.remove()
  }
}, 10000)
