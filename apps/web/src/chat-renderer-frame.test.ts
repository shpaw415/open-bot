import { afterAll, expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { connectRenderer } from "./chat-renderer-frame"

const registeredHere = !GlobalRegistrator.isRegistered
if (registeredHere) GlobalRegistrator.register({ url: "https://chat.test/" })
afterAll(() => {
  if (registeredHere) GlobalRegistrator.unregister()
})

function fixture() {
  const peer = {}
  const frame = Object.assign(new EventTarget(), {
    contentWindow: peer,
    srcdoc: "",
  })
  const draws: unknown[] = []
  const changes: (number | undefined)[] = []
  let failed = false
  let closed = false
  const client = connectRenderer(
    frame as unknown as HTMLIFrameElement,
    { html: "<main></main>", scripts: ["const example = '</script><img>'"] },
    (height) => changes.push(height),
    () => {
      failed = true
    },
  )
  const proof = /proof: "([0-9-]+)"/.exec(frame.srcdoc)?.[1]
  expect(proof).toBeTruthy()
  const port = {
    postMessage(data: unknown) {
      draws.push(data)
    },
    onmessage: undefined as undefined | ((event: { data: unknown }) => void),
    close() {
      closed = true
    },
  }
  function hello(source = peer, origin = "null", nonce = proof) {
    window.dispatchEvent(
      Object.assign(new Event("message"), {
        data: { type: "ob-chat-renderer", proof: nonce },
        source,
        origin,
        ports: [port],
      }),
    )
  }
  const send = (source: string, streaming = true) =>
    client.send({ source, streaming, language: "diagram" })
  return {
    frame,
    peer,
    hello,
    send,
    draws,
    changes,
    dispose: client.dispose,
    failed: () => failed,
    closed: () => closed,
    reply: (type: string, value?: number) =>
      port.onmessage?.({ data: { type, value } }),
  }
}

test("only the original opaque renderer can connect, and no code enters the document", () => {
  const f = fixture()
  try {
    const source = "</script><b>private block</b>"
    f.send(source)
    expect(f.frame.srcdoc).not.toContain(source)
    expect(f.frame.srcdoc).not.toContain("</script><img>")
    expect(f.frame.srcdoc).toContain("default-src 'none'")
    f.hello({})
    f.hello(f.peer, "https://other.test")
    f.hello(f.peer, "null", "wrong")
    f.reply("ready")
    expect(f.draws).toEqual([])
    f.hello()
    f.reply("ready")
    expect(f.draws).toEqual([{ source, language: "diagram", streaming: true }])
    f.frame.dispatchEvent(new Event("load"))
    f.frame.dispatchEvent(new Event("load"))
    expect(f.failed()).toBe(true)
    expect(f.closed()).toBe(true)
    f.hello()
    f.reply("done")
    f.send("never")
    expect(f.draws).toHaveLength(1)
  } finally {
    f.dispose()
  }
})

test("drawing is serialized, updates coalesce, heights are bounded and errors retire the channel", () => {
  const f = fixture()
  try {
    f.hello()
    f.reply("ready")
    f.send("a")
    f.send("ab")
    f.send("abc", false)
    expect(f.draws).toHaveLength(1)
    f.reply("partial")
    expect(f.draws[1]).toEqual({
      language: "diagram",
      source: "abc",
      streaming: false,
    })
    f.reply("height", NaN)
    f.reply("height", 99999)
    f.reply("height", -99)
    f.reply("done")
    expect(f.changes).toEqual([4096, 48, undefined])
    f.reply("error")
    expect(f.failed()).toBe(true)
    expect(f.closed()).toBe(true)
  } finally {
    f.dispose()
  }
})
