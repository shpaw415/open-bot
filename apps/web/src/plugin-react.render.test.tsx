import { afterAll, expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { act, StrictMode } from "react"
import { createRoot } from "react-dom/client"
import type { OpenBot, WindowState } from "../../../packages/plugin-kit/src/sdk"
import {
  actionFailure,
  PluginProvider,
  useDatabase,
  useDraft,
  useFab,
  useModal,
  useThread,
} from "../../../packages/plugin-react/src"
import { schema } from "../../../packages/plugin-react/src/schema"
import { App, DataTable } from "../../../packages/plugin-ui/src"

const registeredHere = !GlobalRegistrator.isRegistered
if (registeredHere) GlobalRegistrator.register()
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
afterAll(() => {
  delete schema.items
  if (registeredHere) GlobalRegistrator.unregister()
})
schema.items = { keys: ["id"], columns: ["id", "name"] }
const spec = { name: "items", key: "id", columns: ["id", "name"] } as const
function useTestTable() {
  return useDatabase<{ id: string; name: string }>(spec)
}
let db: ReturnType<typeof useTestTable>
let draft: ReturnType<typeof useDraft<"name">>
function Probe() {
  db = useTestTable()
  draft = useDraft(
    useThread()?.id ?? "default",
    { name: "" },
    { checkpoint: true },
  )
  const modal = useModal("add")
  const fab = useFab("add")
  return (
    <App language="fr">
      {modal && "modal"}
      {fab && "fab"}
      <DataTable source={db} columns={["name"]} />
    </App>
  )
}
test("unavailable bridge settles, partial capabilities stay unavailable", async () => {
  const node = document.createElement("div")
  const root = createRoot(node)
  await act(async () =>
    root.render(
      <PluginProvider>
        <Probe />
      </PluginProvider>,
    ),
  )
  expect(node.textContent).toBe("Données indisponibles.")
  expect(actionFailure({ code: "cancelled" })).toBe("cancelled")
  expect(actionFailure({ code: "denied" })).toBe("denied")
  expect(actionFailure({})).toBe("failed")
  await act(async () => root.unmount())
})
test("strict mode cleans listeners, drafts follow threads and hidden writes do not read", async () => {
  const node = document.createElement("div")
  const root = createRoot(node)
  let reads = 0,
    writes = 0,
    listeners = 0
  let windowChange!: (value: WindowState) => void
  let switchThread!: (value: unknown) => void
  let restore!: (value: unknown) => void
  let complete!: () => void
  const dirty: boolean[] = []
  const bridge = {
    system: { info: async () => ({ language: "fr" }) },
    supports: (name: string) => !name.startsWith("fab"),
    fab: {},
    modal: { open: async () => {} },
    context: { thread: { id: "a" } },
    onContext: (fn: typeof switchThread) => {
      switchThread = fn
      listeners++
      return () => listeners--
    },
    window: {
      onChange: (fn: typeof windowChange) => {
        windowChange = fn
        listeners++
        return () => listeners--
      },
      save: async () => {},
      restore: () =>
        new Promise((resolve) => {
          restore = resolve
        }),
      setDirty: async (next: boolean) => {
        dirty.push(next)
      },
    },
    db: {
      onChange: () => {
        listeners++
        return () => listeners--
      },
      all: async () => {
        reads++
        return [{ id: "one", name: "Tea" }]
      },
      run: (sql: string, params: unknown[]) => {
        expect(sql).toBe('INSERT INTO "items" ("id","name") VALUES (?,?)')
        expect(params).toEqual(["two", "Book"])
        writes++
        return new Promise<void>((resolve) => {
          complete = resolve
        })
      },
    },
  } as unknown as OpenBot
  await act(async () =>
    root.render(
      <StrictMode>
        <PluginProvider bridge={bridge}>
          <Probe />
        </PluginProvider>
      </StrictMode>,
    ),
  )
  expect(node.textContent).toContain("Tea")
  expect(node.textContent).toContain("modal")
  expect(node.textContent).not.toContain("fab")
  expect(listeners).toBe(3)
  await act(async () => draft.edit({ name: "first" }))
  const first = draft
  await act(async () => {
    restore({ scope: "a", fields: { name: "late" } })
    draft.edit({ name: "new" })
  })
  expect(first.resetIfUnchanged()).toBe(false)
  expect(draft.value.name).toBe("new")
  await act(async () => switchThread({ thread: { id: "b" } }))
  expect(draft.value.name).toBe("")
  expect(first.resetIfUnchanged()).toBe(false)
  await act(async () => switchThread({ thread: { id: "a" } }))
  expect(draft.value.name).toBe("new")
  expect(dirty.at(-1)).toBe(true)
  const create = () => db.create({ id: "two", name: "Book" })
  await act(async () => {
    void create()
    void create()
  })
  expect(writes).toBe(1)
  const before = reads
  await act(async () =>
    windowChange({ active: false, visible: false, split: false }),
  )
  await act(async () => complete())
  expect(reads).toBe(before)
  await act(async () =>
    windowChange({ active: true, visible: true, split: false }),
  )
  expect(reads).toBe(before + 1)
  await act(async () => root.unmount())
  expect(listeners).toBe(0)
})
