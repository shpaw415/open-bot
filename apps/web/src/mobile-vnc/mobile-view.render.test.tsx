import { afterEach, beforeEach, expect, test } from "bun:test"
import { act, createRef, StrictMode } from "react"
import type { Root } from "react-dom/client"
import { setupReactDom } from "../test-support/react-dom"
import type { Engine, MobileProps } from "./types"

const { createRoot } = await setupReactDom()
const { MobileScreenStage } = await import("./MobileScreenStage")
const { RemoteKeyboard } = await import("./RemoteKeyboard")

let root: Root
let host: HTMLDivElement
beforeEach(() => {
  host = document.createElement("div")
  document.body.append(host)
  root = createRoot(host)
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
})

const tap = async (name: string) => {
  const button = [...host.querySelectorAll("button")].find(
    (el) => (el.getAttribute("aria-label") ?? el.textContent?.trim()) === name,
  )
  if (!button) throw new Error(`Missing ${name}`)
  await act(async () => button.click())
}
const noop = () => {}
const props: MobileProps = {
  title: "Synthetic test",
  path: "",
  held: false,
  error: "",
  reloadKey: 0,
  onToggleControl: noop,
  controlDisabled: false,
  onReload: noop,
  driving: false,
  canDrive: () => false,
  onDisconnect: noop,
  onLock: () => noop,
  recovery: false,
}
async function stage(options: Partial<MobileProps>) {
  await act(async () =>
    root.render(
      <StrictMode>
        <MobileScreenStage {...props} {...options} />
      </StrictMode>,
    ),
  )
}

test("offline chat handback stays available without a frame, only explicit Done notifies", async () => {
  const sent: string[] = []
  await stage({
    held: true,
    error: "offline",
    onReleaseSilent: () => sent.push("silent"),
    onToggleControl: () => sent.push("done"),
  })
  expect(host.querySelector("iframe")).toBeNull()
  expect(host.querySelector('[data-ob-tour="desktop.controls"]')).not.toBeNull()
  await tap("Release")
  expect(sent).toEqual([])
  expect(host.querySelector(".ob-mvnc-surface")?.hasAttribute("inert")).toBe(
    true,
  )
  await tap("Return silently")
  await tap("Release")
  await tap("Done and tell agent")
  expect(sent).toEqual(["silent", "done"])
})

test("a restored viewer never announces Done or takes on a recovery check", async () => {
  const actions: string[] = []
  const recovery = {
    recovery: true,
    onReleaseSilent: () => actions.push("silent"),
    onToggleControl: () => actions.push("take"),
  }
  await stage({ ...recovery, onRecovery: () => actions.push("check") })
  expect(host.textContent).not.toContain("Release")
  expect(host.textContent).not.toContain("Take control")
  await tap("Check again")
  await stage({ ...recovery, held: true, onResume: noop })
  expect(host.textContent).toContain("Another viewer")
  expect(host.textContent).toContain("Resume control")
  await tap("Release")
  expect(host.textContent).not.toContain("Done and tell agent")
  await tap("Return silently")
  expect(actions).toEqual(["check", "silent"])
})

test("localized overlay closes tools before the stage and suspends on focus leaving for a dialog", async () => {
  let closed = 0,
    suspended = 0
  await stage({
    fr: true,
    held: true,
    driving: true,
    onDisconnect: () => suspended++,
    onClose: () => closed++,
  })
  await tap("Plus")
  await tap("Guide des gestes")
  expect(host.textContent).toContain("Glissez")
  const pressEscape = () =>
    act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))
    })
  await pressEscape()
  expect(host.textContent).not.toContain("Glissez")
  expect(closed).toBe(0)
  const other = document.createElement("button")
  other.setAttribute("role", "dialog")
  document.body.append(other)
  try {
    await act(async () => other.focus())
    expect(suspended).toBe(1)
  } finally {
    other.remove()
  }
  await pressEscape()
  expect(closed).toBe(1)
})

async function keyboard(outcome: ReturnType<Engine["type"]> = "sent") {
  const input = createRef<HTMLInputElement>()
  const sent: string[] = []
  const engine = {
    type: (value: string) => {
      sent.push(value)
      return outcome
    },
    key: (name: string) => {
      sent.push(name)
      return true
    },
  } as Engine
  await act(async () =>
    root.render(
      <StrictMode>
        <RemoteKeyboard fr={false} input={input} engine={{ current: engine }} />
      </StrictMode>,
    ),
  )
  const field = input.current
  if (!field) throw new Error("Missing keyboard field")
  const element = field
  async function transfer(value: string, name = "paste") {
    const event = new Event(name, { bubbles: true, cancelable: true })
    Object.defineProperty(
      event,
      name === "paste" ? "clipboardData" : "dataTransfer",
      { value: { getData: () => value } },
    )
    await act(async () => {
      element.dispatchEvent(event)
    })
    expect(event.defaultPrevented).toBe(true)
  }
  return { field, transfer, sent }
}

test("masked and plain paste and drop inspect original text and never join lines or type a partial draft", async () => {
  const { field, transfer, sent } = await keyboard()
  expect(field.closest('[data-ob-ui-protected="true"]')).toBeTruthy()
  await transfer("123")
  for (const masked of [false, true]) {
    if (masked) await tap("Mask text")
    expect(field.type).toBe(masked ? "password" : "text")
    for (const data of [
      "x\r\ny",
      "\t",
      "\u2028",
      "\ud800",
      "x".repeat(254),
      "a🔥",
    ]) {
      field.setSelectionRange(1, 1)
      await transfer(data)
      expect(field.value).toBe("123")
      await transfer(data, "drop")
      expect(field.value).toBe("123")
    }
  }
  field.setSelectionRange(1, 2)
  await transfer("é".repeat(254))
  expect(field.value).toBe(`1${"é".repeat(254)}3`)
  expect(sent).toEqual([])
  await tap("Type")
  await tap("Type")
  expect(sent).toEqual([`1${"é".repeat(254)}3`])
  expect(field.value).toBe("")
})

test("composition, local Enter, accent conversion and remote Enter each require explicit actions", async () => {
  const { field, transfer, sent } = await keyboard()
  await transfer("e\u0301")
  await tap("Type")
  expect(sent).toEqual([])
  await tap("Use composed accents")
  await act(async () => {
    field.dispatchEvent(new Event("compositionstart", { bubbles: true }))
  })
  await tap("Type")
  expect(sent).toEqual([])
  await act(async () => {
    field.dispatchEvent(new Event("compositionend", { bubbles: true }))
  })
  await act(async () => {
    field.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    )
  })
  await tap("Keys")
  await tap("Enter")
  expect(sent).toEqual([])
  await tap("Close")
  await tap("Type")
  await tap("Keys")
  await tap("Enter")
  expect(sent).toEqual(["é", "Enter"])
})

test("interruption does not leave a replayable draft and a destructive shortcut requires confirmation", async () => {
  const { field, transfer, sent } = await keyboard("interrupted")
  await transfer("demo")
  await tap("Type")
  expect(field.value).toBe("")
  expect(host.textContent).toContain("Interrupted")
  await tap("Keys")
  await tap("Ctrl+Alt+Delete")
  expect(sent).toEqual(["demo"])
  await tap("Send Ctrl+Alt+Delete")
  expect(sent).toEqual(["demo", "Ctrl+Alt+Delete"])
})
