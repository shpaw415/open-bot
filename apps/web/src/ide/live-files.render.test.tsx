import { afterAll, afterEach, expect, spyOn, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { act } from "react"
import { PaneNavContext } from "../back-nav"
import type { StreamEvent } from "../chat-view"
import { dirtyForms } from "../dirty-form"
import * as monaco from "../MonacoEditor"
import { Ide } from "./Ide"

const ownsDom = !GlobalRegistrator.isRegistered
if (ownsDom) GlobalRegistrator.register({ url: "http://localhost/" })
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const { createRoot } = await import("react-dom/client")
const originalFetch = globalThis.fetch
const originalConfirm = window.confirm
const project = {
  id: "demo",
  name: "demo",
  path: "/home/agent/workspace/demo",
  createdAt: 1,
}
const path = `${project.path}/demo.txt`
const text = (content: string) => Response.json({ type: "text", content })
let dispose: () => Promise<void>
afterEach(async () => {
  await dispose()
  globalThis.fetch = originalFetch
  window.confirm = originalConfirm
})
afterAll(async () => {
  if (ownsDom) await GlobalRegistrator.unregister()
})

async function fixture() {
  const host = document.body.appendChild(document.createElement("div"))
  const root = createRoot(host)
  const dirs: string[] = []
  const reads: {
    answer: (response: Response) => void
    signal?: AbortSignal | null
  }[] = []
  let edit: (value: string) => void = () => {
    throw new Error("no editor")
  }
  let emit: (event: StreamEvent) => void = () => {
    throw new Error("no subscription")
  }
  const editor = spyOn(monaco, "default").mockImplementation(
    ({ value, onChange }) => {
      edit = (next) => onChange?.(next, {} as never)
      return <pre>{value}</pre>
    },
  )
  dispose = async () => {
    await act(async () => root.unmount())
    editor.mockRestore()
    host.remove()
  }
  globalThis.fetch = (async (input, init) => {
    const url = new URL(String(input), "http://test")
    if (url.pathname.endsWith("/files")) {
      dirs.push(url.searchParams.get("path") ?? "")
      return Response.json([
        { name: "demo.txt", type: "file" },
        { name: "other.txt", type: "file" },
        { name: "src", type: "directory" },
      ])
    }
    if (url.pathname.endsWith("/file")) {
      const pending = Promise.withResolvers<Response>()
      reads.push({ answer: pending.resolve, signal: init?.signal })
      return pending.promise
    }
    return Response.json({})
  }) as typeof fetch
  await act(async () =>
    root.render(
      <PaneNavContext.Provider
        value={{
          pathname: "/projects",
          active: true,
          search: "?id=demo",
          backOr: () => {},
          pushSearch: () => true,
        }}
      >
        <Ide
          project={project}
          onBack={() => {}}
          subscribe={(listener) => {
            emit = listener
            return () => {}
          }}
        />
      </PaneNavContext.Provider>,
    ),
  )
  const click = (label: string) =>
    act(async () => {
      const node =
        label === "Close"
          ? host.querySelector("button[aria-label=Close]")
          : [...host.querySelectorAll("span")].find(
              (n) => n.textContent === label,
            )
      if (!(node instanceof HTMLElement)) throw new Error(`missing ${label}`)
      node.click()
    })
  const changes = (properties: unknown) =>
    act(async () => {
      emit({ type: "project.files", properties })
      await Bun.sleep(410)
    })
  const answer = (i: number, content: string) =>
    act(async () => reads[i]?.answer(text(content)))
  await click("demo.txt")
  await answer(0, "original")
  expect(host.querySelector("pre")?.textContent).toBe("original")
  return {
    host,
    dirs,
    reads,
    answer,
    changes,
    click,
    edit: (next: string) => act(async () => edit(next)),
  }
}

test("typing while an external reload is in flight preserves the unsaved edit", async () => {
  const f = await fixture()
  await f.changes({ files: [path] })
  await f.edit("mine")
  await f.answer(1, "theirs")
  expect(f.host.querySelector("pre")?.textContent).toBe("mine")
  expect(dirtyForms.hasDirty()).toBe(true)
  expect(f.reads[1]?.signal?.aborted).toBe(true)
})

test("confirmed discard releases the tab and reopening reads fresh data", async () => {
  const f = await fixture()
  await f.edit("mine")
  window.confirm = () => false
  await f.click("Close")
  expect(dirtyForms.hasDirty()).toBe(true)
  window.confirm = () => true
  await f.click("Close")
  expect(dirtyForms.hasDirty()).toBe(false)
  await f.click("demo.txt")
  await f.answer(1, "latest")
  expect(f.host.querySelector("pre")?.textContent).toBe("latest")
})

test("bulk changes refresh loaded directories and the active file without scanning unopened paths", async () => {
  const f = await fixture()
  await f.click("src")
  f.dirs.length = 0
  await f.changes({
    files: Array.from(
      { length: 250 },
      (_, i) => `${project.path}/new${i}/a/b.txt`,
    ),
  })
  expect(f.dirs.length).toBe(1)
  expect(f.reads).toHaveLength(1)
  f.dirs.length = 0
  await f.changes({ refresh: true })
  expect(f.dirs.sort()).toEqual([project.path, `${project.path}/src`])
  await f.answer(1, "external")
  expect(f.host.querySelector("pre")?.textContent).toBe("external")
})

test("a delayed reload finishes before a single trailing refresh", async () => {
  const f = await fixture()
  await f.changes({ files: [path] })
  await f.changes({ files: [path] })
  expect(f.reads).toHaveLength(2)
  expect(f.reads[1]?.signal?.aborted).toBe(false)
  await f.answer(1, "second")
  expect(f.host.querySelector("pre")?.textContent).toBe("second")
  await act(async () => {
    await Bun.sleep(410)
  })
  expect(f.reads).toHaveLength(3)
  await f.answer(2, "latest")
  expect(f.host.querySelector("pre")?.textContent).toBe("latest")
})

test("a changed background tab reloads only when selected, and dirty tabs are kept", async () => {
  const f = await fixture()
  await f.click("other.txt")
  await f.answer(1, "other")
  await f.edit("edited")
  await f.changes({ files: [path] })
  expect(f.reads).toHaveLength(2)
  await f.click("demo.txt")
  expect(f.reads).toHaveLength(3)
  await f.answer(2, "updated")
  expect(f.host.querySelector("pre")?.textContent).toBe("updated")
  await f.changes({ files: [`${project.path}/other.txt`] })
  await f.click("other.txt")
  expect(f.reads).toHaveLength(3)
  expect(f.host.querySelector("pre")?.textContent).toBe("edited")
})

test("closing and reopening during a reload rejects a stale response", async () => {
  const f = await fixture()
  await f.changes({ files: [path] })
  await f.click("Close")
  await f.click("demo.txt")
  await f.answer(2, "current")
  await f.answer(1, "stale")
  expect(f.reads[1]?.signal?.aborted).toBe(true)
  expect(f.host.querySelector("pre")?.textContent).toBe("current")
})
