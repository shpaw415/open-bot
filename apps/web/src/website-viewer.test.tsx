import { afterAll, expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { PrivateChromeView } from "./PrivateChromeView"
import { trustedClick } from "./test-trusted"
import { fieldCrops, type ViewerFrame } from "./website-viewer"

const registeredHere = !GlobalRegistrator.isRegistered
if (registeredHere) GlobalRegistrator.register({ url: "https://viewer.test/" })
const environment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean
}
const previous = environment.IS_REACT_ACT_ENVIRONMENT
environment.IS_REACT_ACT_ENVIRONMENT = true
afterAll(() => {
  environment.IS_REACT_ACT_ENVIRONMENT = previous
  if (registeredHere) GlobalRegistrator.unregister()
})

test("two fields use only their interior pixels, including a password-first correction", () => {
  const username = {
    id: "user",
    role: "username" as const,
    label: "Email",
    x: 19.4,
    y: 28.3,
    width: 300,
    height: 37,
  }
  const password = {
    ...username,
    id: "pass",
    role: "password" as const,
    label: "Password",
    y: 120,
    focused: true,
  }
  const frame: ViewerFrame = {
    sequence: 0,
    image: "",
    width: 480,
    height: 216,
    generation: "current",
    controls: [username, password],
  }
  expect(fieldCrops(frame, "credentials")).toEqual([
    { x: 20, y: 29, width: 299, height: 36 },
    { x: 20, y: 120, width: 299, height: 37 },
  ])
  expect(fieldCrops(frame, "username")).toBeUndefined()
  for (const change of [
    { id: username.id },
    { focused: false },
    { x: -1 },
    { y: 40 },
    { y: 210 },
    { width: Number.NaN },
    { height: 0.9 },
  ]) {
    const controls = [username, { ...password, ...change }]
    expect(fieldCrops({ ...frame, controls }, "credentials")).toBeUndefined()
  }
})

class Socket {
  static latest: Socket
  onclose?: (event: { code: number }) => void
  constructor() {
    Socket.latest = this
  }
  close() {}
}

const flush = (ms: number) =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms))
  })

async function viewer(
  check: (calls: string[], element: HTMLElement) => Promise<void>,
  options: { occupied?: boolean; stale?: boolean; connection?: boolean } = {},
) {
  const el = document.createElement("div")
  document.body.append(el)
  const root = createRoot(el)
  const original = globalThis.WebSocket
  globalThis.WebSocket = Socket as unknown as typeof WebSocket
  const calls: string[] = []
  try {
    await act(async () =>
      root.render(
        <PrivateChromeView
          en
          site="Facebook"
          stage="username"
          manual={false}
          readOnly={false}
          interacted
          busy={false}
          connection={options.connection ?? true}
          attach={async () => {
            calls.push("attach")
            return options.occupied
              ? { state: "busy" }
              : { state: "ticket", ticket: "test" }
          }}
          run={(action) => calls.push(action)}
          recover={async () => {
            calls.push("recover")
            return !options.stale
          }}
        />,
      ),
    )
    await flush(20)
    expect(calls).toEqual(["attach"])
    await check(calls, el)
  } finally {
    await act(async () => root.unmount())
    el.remove()
    globalThis.WebSocket = original
  }
}

async function disconnect(code: number) {
  await act(async () => Socket.latest.onclose?.({ code }))
  await flush(320)
  await flush(20)
}

test("an ordinary socket loss restores once after status without repeating any action", async () => {
  await viewer(async (calls, el) => {
    const original = Socket.latest
    await disconnect(1006)
    expect(Socket.latest).not.toBe(original)
    await disconnect(1006)
    expect(calls).toEqual(["attach", "recover", "attach"])
    expect(el.textContent).toContain("Reconnect")
    expect(el.querySelector("input,textarea,[contenteditable]")).toBeNull()
  })
})

test("a changed target, a policy close and a generic viewer do not reattach", async () => {
  await viewer(async (calls) => {
    await disconnect(4001)
    expect(calls).toEqual(["attach", "status"])
  })
  await viewer(async (calls) => {
    await disconnect(1008)
    expect(calls).toEqual(["attach"])
  })
  await viewer(
    async (calls) => {
      await disconnect(1006)
      expect(calls).toEqual(["attach"])
    },
    { connection: false },
  )
})

test("an occupied viewer waits for the owner, then requires fresh matching status", async () => {
  await viewer(
    async (calls, el) => {
      await flush(320)
      expect(calls).toEqual(["attach"])
      expect(el.textContent).toContain("already open")
      const button = el.querySelector("button:not([disabled])")
      if (!button) throw Error("missing Reconnect")
      await act(async () => trustedClick(button))
      await flush(20)
      expect(calls).toEqual(["attach", "recover"])
      expect(el.textContent).toContain("Reconnect")
    },
    { occupied: true, stale: true },
  )
})
