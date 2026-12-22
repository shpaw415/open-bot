import {
  PluginProvider,
  useBridge,
  useLanguage,
  useTheme,
  useWindowState,
} from "@open-bot/plugin-react"
import { App, Button, DataTable, Field, Form, Page } from "@open-bot/plugin-ui"
import { useEffect, useRef, useState } from "react"
import { createRoot } from "react-dom/client"
import { inventoryFile, inventoryRows } from "./csv"
import { Notes } from "./notes"
import { strings } from "./strings"

type Item = { id: number; name: string; qty: number }
function Stock() {
  const host = useBridge()
  const lang = useLanguage()
  const t = strings[lang]
  const visible = useWindowState()?.visible !== false
  const [items, setItems] = useState<Item[]>()
  const [preview, setPreview] = useState<ReturnType<typeof inventoryRows>>([])
  const [filter, setFilter] = useState("")
  const edited = useRef(false)
  useEffect(() => {
    if (!host?.supports("window.restore")) return
    let active = true
    void host.window
      .restore()
      .then((value) => {
        if (
          active &&
          !edited.current &&
          value &&
          typeof value === "object" &&
          "filter" in value &&
          typeof value.filter === "string" &&
          value.filter.length <= 100
        )
          setFilter(value.filter)
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [host])
  useEffect(() => {
    if (!host?.supports("window.status") || !items || !visible) return
    const units = lang === "fr" ? "unités en stock" : "units in stock"
    void host.window
      .status(
        "inventory",
        items.reduce((n, item) => n + item.qty, 0) + " " + units,
      )
      .catch(() => {})
  }, [host, items, visible, lang])
  const [error, setError] = useState("")
  const [name, setName] = useState("")
  const [qty, setQty] = useState("1")
  const dirty = name.length > 0 || qty !== "1"
  useEffect(() => {
    if (host?.supports("window.setDirty"))
      void host.window.setDirty(dirty).catch(() => {})
  }, [host, dirty])
  const [demo, setDemo] = useState(false)
  const [busy, setBusy] = useState(false)
  const [version, refresh] = useState(0)
  const saved = useRef<(() => void) | undefined>(undefined)
  useEffect(() => {
    if (!visible) return
    const controller = new AbortController()
    const url = new URL("api/live", document.baseURI)
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:"
    let socket: WebSocket
    let timer: ReturnType<typeof setTimeout>
    let delay = 1000
    let live = false
    function connect() {
      socket = new WebSocket(url)
      socket.onmessage = (event) => {
        if (controller.signal.aborted) return
        try {
          const data = JSON.parse(event.data)
          if (Array.isArray(data.items)) {
            setItems(data.items)
            live = true
            delay = 1000
          }
        } catch {
          setError(t.offline)
        }
      }
      socket.onclose = () => {
        if (controller.signal.aborted) return
        timer = setTimeout(connect, delay)
        delay = Math.min(15000, delay * 2)
      }
    }
    connect()
    void fetch("api/items", { signal: controller.signal })
      .then(async (res) => {
        if (!res.ok) throw Error()
        const data = await res.json()
        if (!live && !controller.signal.aborted) setItems(data.items)
      })
      .catch(() => {
        if (!live && !controller.signal.aborted) setError(t.offline)
      })
    return () => {
      controller.abort()
      clearTimeout(timer)
      socket.close()
    }
  }, [visible, version, t])
  function previewFile(file: { name: string; bytes: ArrayBuffer }) {
    try {
      setPreview(inventoryRows(file))
      setError("")
    } catch {
      setPreview([])
      setError(t.badFile)
    }
  }
  useEffect(() => {
    if (!host) return
    const off = [
      host.onInput((input) => {
        if (input.kind === "resource" && input.resource.kind === "file")
          previewFile(input.resource)
      }),
      host.tours?.simulate("example", () => {
        setDemo(true)
        return () => setDemo(false)
      }),
      host.tours?.simulate("saved", () => {
        setDemo(true)
        return () => setDemo(false)
      }),
      host.tours?.register(
        "saved",
        ({ signal }) =>
          new Promise<void>((resolve) => {
            saved.current = resolve
            signal.addEventListener(
              "abort",
              () => {
                saved.current = undefined
                resolve()
              },
              { once: true },
            )
          }),
      ),
    ]
    return () => {
      for (const dispose of off) dispose?.()
    }
  }, [host, t])
  async function mutate(id?: number) {
    if (busy || demo) return
    setBusy(true)
    try {
      const result = await fetch(
        id === undefined ? "api/items" : "api/items/" + id,
        id === undefined
          ? {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ name, qty: Number(qty) }),
            }
          : { method: "DELETE" },
      )
      if (!result.ok) throw Error()
      if (id === undefined) {
        setName("")
        setQty("1")
        saved.current?.()
      }
      setError("")
      refresh((v) => v + 1)
    } catch {
      setError(t.offline)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Page title={t.title}>
      {host?.supports("tours.offer") && (
        <Button onClick={() => host.tours.offer("inventory")}>
          {lang === "fr" ? "Visite guidée" : "Guided tour"}
        </Button>
      )}
      <Form
        onSubmit={(event) => {
          event.preventDefault()
          void mutate()
        }}
      >
        <Field
          label={t.itemName}
          data-ob-tour="stock.name"
          id="name-input"
          required
          value={demo ? "Café" : name}
          disabled={busy || demo}
          onChange={(e) => setName(e.target.value)}
        />
        <Field
          label={t.qty}
          data-ob-tour="stock.quantity"
          id="qty-input"
          type="number"
          min="0"
          required
          value={demo ? "12" : qty}
          disabled={busy || demo}
          onChange={(e) => setQty(e.target.value)}
        />
        <Button
          type="submit"
          data-ob-tour="stock.add"
          id="add-button"
          disabled={busy || demo}
        >
          {t.add}
        </Button>
        {dirty && (
          <Button
            disabled={busy || demo}
            onClick={() => {
              setName("")
              setQty("1")
            }}
          >
            {lang === "fr" ? "Annuler les modifications" : "Discard edits"}
          </Button>
        )}
      </Form>
      {demo && <output>Café × 12</output>}
      {host?.supports("resources.pickFile") && (
        <Button
          onClick={() =>
            void host.resources
              .pickFile()
              .then(previewFile, () => setError(t.unavailable))
          }
        >
          {t.pick}
        </Button>
      )}
      {preview.length > 0 && (
        <div>
          {t.preview}
          {preview.map((row, i) => (
            <Button
              // biome-ignore lint/suspicious/noArrayIndexKey: immutable preview with possible duplicate CSV lines
              key={i}
              disabled={busy || demo}
              onClick={() => {
                setName(row.name)
                setQty(String(row.qty))
              }}
            >
              {row.name} × {row.qty}
            </Button>
          ))}
        </div>
      )}
      {host?.supports("resources.share") && (
        <Button
          draggable
          disabled={!items?.length}
          onDragStart={(e) => {
            if (host.supports("resources.drag"))
              host.resources.drag(e.nativeEvent, inventoryFile(items ?? []))
          }}
          onClick={() =>
            void host.resources
              .share(inventoryFile(items ?? []))
              .catch(() => setError(t.unavailable))
          }
        >
          {t.share}
        </Button>
      )}
      {error && (
        <p role="alert">
          {error}{" "}
          <Button
            onClick={() => {
              setError("")
              refresh((v) => v + 1)
            }}
          >
            {lang === "fr" ? "Réessayer" : "Retry"}
          </Button>
        </p>
      )}
      <Field
        label={lang === "fr" ? "Filtrer" : "Filter"}
        maxLength={100}
        value={filter}
        onChange={(e) => {
          edited.current = true
          setFilter(e.target.value)
          if (host?.supports("window.save"))
            void host.window.save({ filter: e.target.value }).catch(() => {})
        }}
      />
      <DataTable
        data-ob-tour="stock.list"
        columns={["name", "qty"]}
        labels={{ name: t.item, qty: t.qty }}
        rowKey="id"
        source={{
          rows: items?.filter((row) =>
            row.name.toLowerCase().includes(filter.toLowerCase()),
          ),
          refresh: () => refresh((v) => v + 1),
        }}
        renderActions={(row) => (
          <Button disabled={busy || demo} onClick={() => void mutate(row.id)}>
            {t.remove} {row.name}
          </Button>
        )}
      />
    </Page>
  )
}

function Root() {
  return (
    <App theme={useTheme()} language={useLanguage()}>
      {location.pathname.endsWith("/notes") ? <Notes /> : <Stock />}
    </App>
  )
}
createRoot(document.getElementById("root")!).render(
  <PluginProvider>
    <Root />
  </PluginProvider>,
)
