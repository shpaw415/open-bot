import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { createRoot } from "react-dom/client"
import {
  type AppearanceSlot,
  appearanceSlots,
} from "../../../../packages/plugin-kit/src/appearance"
import {
  type Catalog,
  type Change,
  choices,
  resolveStudio,
  type State,
  widths,
} from "./model"
import { Stage } from "./stage"
import "./studio.css"

type Props = { catalog: Catalog; state: State; change: (patch: Change) => void }
const labels: Record<AppearanceSlot, string> = {
  theme: "Palette",
  tokens: "Typography & spacing",
  chrome: "Navigation",
  desktop: "Desktop",
  chat: "Chat",
  brand: "Brand",
  cursor: "Pointer",
  sounds: "Sounds",
  tools: "Developer tools",
}
const sizes = { fit: "Fit", mobile: "Mobile", split: "Split" }
const standalone = new URLSearchParams(location.search).get("stage") === "1"

function Inspector({ catalog: c, state: s, change }: Props) {
  const result = resolveStudio(c, s)
  const frame = useRef<HTMLIFrameElement>(null)
  const [width, setWidth] = useState(0)
  const [preview, setPreview] = useState<{
    overflow: boolean
    forced: boolean
  }>()
  useLayoutEffect(() => {
    const node = frame.current
    if (!node) return
    const resize = new ResizeObserver(() => setWidth(node.clientWidth))
    resize.observe(node)
    function receive(e: MessageEvent) {
      if (
        e.origin === location.origin &&
        e.source === node?.contentWindow &&
        e.data?.type === "studio-size"
      )
        setPreview({
          overflow: e.data.overflow === true,
          forced: e.data.forced === true,
        })
    }
    window.addEventListener("message", receive)
    return () => {
      resize.disconnect()
      window.removeEventListener("message", receive)
    }
  }, [])
  const colors = result[s.theme].tokens
  const packs = c.appearance.packs ?? []
  return (
    <div className="studio">
      <header className="studio-top">
        <svg
          width="31"
          height="31"
          viewBox="0 0 32 32"
          role="img"
          aria-label="Open-bot"
        >
          <rect width="32" height="32" rx="9" fill="#554bc2" />
          <path fill="#fff" d="M6 20a10 10 0 0 1 10-10v10z" />
          <path fill="#b7ffdb" d="M17 6a9 9 0 0 1 9 9h-9z" />
          <circle cx="21.5" cy="21.5" r="4.5" fill="#ffdfa9" />
        </svg>
        <h1>Theme studio</h1>
        <span className="studio-name">{c.name}</span>
        <fieldset className="segments" aria-label="Color mode">
          {(["light", "dark"] as const).map((theme) => (
            <button
              type="button"
              key={theme}
              aria-pressed={s.theme === theme}
              onClick={() => change({ theme })}
            >
              {theme === "light" ? "Light" : "Dark"}
            </button>
          ))}
        </fieldset>
      </header>
      <aside>
        <div className="studio-line">
          <h2>Appearance</h2>
          <button type="button" onClick={() => change({ reset: true })}>
            Reset
          </button>
        </div>
        {!!packs.length && (
          <label>
            Pack
            <select
              value={s.pack}
              onChange={(e) => change({ pack: e.target.value })}
            >
              <option value="">Individual choices</option>
              {packs.map((p) => (
                <option value={p.id} key={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
        )}
        <div className="studio-swatches">
          {(
            [
              "background",
              "surface",
              "message",
              "muted",
              "text",
              "accent",
              "primary",
            ] as const
          ).map((key) => (
            <span
              key={key}
              title={`${key} · ${colors[key]}`}
              style={{ backgroundColor: colors[key] }}
            />
          ))}
        </div>
        {appearanceSlots.map((slot) => {
          const list = choices(c, slot)
          return (
            list.length > 0 && (
              <label key={slot}>
                {labels[slot]}
                <select
                  value={s.selection[slot] ?? ""}
                  onChange={(e) =>
                    change({ selection: { [slot]: e.target.value } })
                  }
                >
                  <option value="">Built-in</option>
                  {list.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.name}
                    </option>
                  ))}
                </select>
              </label>
            )
          )
        })}
        <small>
          {c.pluginId} · {c.revision.slice(0, 8)}
        </small>
      </aside>
      <main>
        <div className="studio-line tools-row">
          <fieldset className="segments" aria-label="Viewport">
            {widths.map((viewport) => (
              <button
                type="button"
                key={viewport}
                aria-pressed={s.viewport === viewport}
                onClick={() => change({ viewport })}
              >
                {sizes[viewport]}
              </button>
            ))}
          </fieldset>
          <small>{width} px</small>
          <a href="?stage=1" target="_blank" rel="noreferrer">
            Open stage ↗
          </a>
        </div>
        <div className="studio-canvas">
          <iframe
            title="Component preview"
            src="?stage=1"
            ref={frame}
            style={{
              width:
                s.viewport === "fit"
                  ? "100%"
                  : s.viewport === "mobile"
                    ? 390
                    : 400,
            }}
          />
        </div>
        <output
          className="studio-report"
          data-ok={
            result.ok && !!preview && !preview.overflow && !preview.forced
          }
        >
          <strong>
            {!preview
              ? "Loading preview…"
              : preview.forced
                ? "Forced colors active · theme bypassed"
                : preview.overflow
                  ? "Horizontal overflow"
                  : result.ok
                    ? "✓ Contrast checks passed"
                    : "Check palette"}
          </strong>
          {!preview?.forced &&
            (["light", "dark"] as const).map((mode) => {
              const { text, focus, rejected } = result[mode]
              return (
                <span key={mode}>
                  {mode === "light" ? "Light" : "Dark"} · text {text.toFixed(2)}{" "}
                  · focus {focus.toFixed(2)}
                  {rejected.length > 0 && ` · replaced ${rejected.join(", ")}`}
                </span>
              )
            })}
        </output>
      </main>
    </div>
  )
}

function Studio({ catalog }: { catalog: Catalog }) {
  const [state, setState] = useState<State>()
  const [error, setError] = useState("")
  useEffect(() => {
    let socket: WebSocket
    let retry: number | undefined
    let delay = 500
    function connect() {
      const url = new URL("events", location.href)
      url.protocol = "ws:"
      socket = new WebSocket(url)
      socket.onmessage = (e) => {
        setState(JSON.parse(e.data))
        setError("")
        delay = 500
      }
      socket.onclose = () => {
        setError("Studio disconnected. Reconnecting…")
        retry = window.setTimeout(connect, delay)
        delay = Math.min(delay * 2, 10000)
      }
    }
    connect()
    return () => {
      window.clearTimeout(retry)
      socket.onclose = null
      socket.close()
    }
  }, [])
  async function change(patch: Change) {
    try {
      const res = await fetch("control", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(patch),
      })
      if (!res.ok)
        setError("Could not change preview. Check the running simulator.")
    } catch {
      setError("Could not reach the simulator.")
    }
  }
  const Screen = standalone ? Stage : Inspector
  return (
    <>
      {error && <div role="alert">{error}</div>}
      {state && <Screen catalog={catalog} state={state} change={change} />}
    </>
  )
}

const root = createRoot(document.getElementById("root") as HTMLElement)
fetch("catalog")
  .then((res) => res.json())
  .then((catalog) => root.render(<Studio catalog={catalog} />))
  .catch(() =>
    root.render(
      <p role="alert">Could not load the theme. Restart the simulator.</p>,
    ),
  )
