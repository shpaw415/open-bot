import { useEffect, useLayoutEffect, useRef, useState } from "react"
import {
  type ResolvedTheme,
  resolveTheme,
  THEME_KEYS,
} from "../../../../packages/plugin-kit/src/theme"
import "../app.css"
import "../desktop/desktop.css"
import "../appearance-protected.css"
import {
  AppearanceBrand,
  AppearanceStage,
  AppearanceWallpaper,
  ThinkingIndicator,
} from "../AppearanceStage"
import { AppearanceContext, useAppearance } from "../appearance-context"
import { playNotifySound } from "../notify-sound"
import { applyShellColors } from "../plugin-theme"
import { chartColors, syntaxColors, terminalColors } from "../tool-colors"
import {
  type Catalog,
  type Change,
  resolveStudio,
  type State,
  views,
} from "./model"

function Chat() {
  const [draft, setDraft] = useState("")
  const [messages, setMessages] = useState<{ id: string; text: string }[]>([])
  const bottom = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (messages.length) bottom.current?.scrollIntoView({ block: "nearest" })
  }, [messages])
  return (
    <div className="sample-chat">
      <div className="ob-chat-log">
        <div className="ob-chat-log-inner">
          <div className="ob-bubble ob-bubble-user">
            <div className="ob-md">What changed in the garden dashboard?</div>
          </div>
          <div className="ob-bubble ob-bubble-assistant">
            <div className="ob-md">
              <strong>Watering schedule</strong>
              <p>I moved the morning cycle an hour earlier.</p>
              <blockquote>Greenhouse · Weekdays</blockquote>
              <pre>
                <code>
                  <span className="ob-diff-remove">− start = "08:00"</span>
                  {"\n"}
                  <span className="ob-diff-add">+ start = "07:00"</span>
                </code>
              </pre>
              <span style={{ color: "var(--ob-success)" }}>
                ✓ Schedule updated
              </span>
            </div>
          </div>
          {messages.map((message) => (
            <div key={message.id} className="ob-bubble ob-bubble-user">
              <div className="ob-md">{message.text}</div>
            </div>
          ))}
          <div className="working" ref={bottom}>
            <ThinkingIndicator size={36} state="thinking" />
            Checking soil moisture…
          </div>
        </div>
      </div>
      <form
        className="ob-composer"
        onSubmit={(e) => {
          e.preventDefault()
          if (!draft.trim()) return
          setMessages((prev) => [
            ...prev.slice(-19),
            { id: crypto.randomUUID(), text: draft },
          ])
          setDraft("")
        }}
      >
        <input
          aria-label="Sample message"
          placeholder="Try a local message…"
          value={draft}
          maxLength={400}
          onChange={(e) => setDraft(e.target.value)}
        />
        <button type="submit" className="primary" disabled={!draft.trim()}>
          Send ↑
        </button>
      </form>
    </div>
  )
}

function Desktop() {
  const [notes, setNotes] = useState(true)
  const [open, setOpen] = useState(true)
  return (
    <div className="desk-root" data-ob-ui-protected="true">
      <div className="desk-stage">
        <AppearanceWallpaper />
        <section className="desk-window" data-active="true" hidden={!open}>
          <div className="desk-title">
            <strong className="desk-name">
              {notes ? "Field notes" : "Tasks"}
            </strong>
            <button
              type="button"
              aria-label="Minimize"
              onClick={() => setOpen(false)}
            >
              −
            </button>
          </div>
          <div className="sample-panel" hidden={!notes}>
            <h2>Morning rounds</h2>
            <textarea
              aria-label="Notes"
              defaultValue="Check the basil seedlings before sunrise."
            />
          </div>
          <div className="sample-panel" hidden={notes}>
            <h2>Today</h2>
            {["Water the herbs", "Check soil moisture", "Pick tomatoes"].map(
              (task) => (
                <label key={task}>
                  <input type="checkbox" /> {task}
                </label>
              ),
            )}
          </div>
        </section>
      </div>
      <div className="desk-bar">
        {["Notes", "Tasks"].map((item) => (
          <button
            type="button"
            key={item}
            aria-pressed={open && notes === (item === "Notes")}
            onClick={() => {
              setOpen(true)
              setNotes(item === "Notes")
            }}
          >
            {item}
          </button>
        ))}
      </div>
    </div>
  )
}

function Controls({ active }: { active: boolean }) {
  const dialog = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    if (!active) dialog.current?.close()
  }, [active])
  const [saved, setSaved] = useState(false)
  return (
    <section className="sample-panel">
      <h2>Workspace settings</h2>
      <label>
        Project name
        <input defaultValue="Greenhouse" onChange={() => setSaved(false)} />
      </label>
      <label>
        <input
          type="checkbox"
          defaultChecked
          onChange={() => setSaved(false)}
        />{" "}
        Show daily summary
      </label>
      <div className="line">
        <button
          type="button"
          className="primary"
          onClick={() => setSaved(true)}
        >
          Save sample
        </button>
        <button type="button" disabled>
          Disabled
        </button>
      </div>
      {saved && (
        <output style={{ color: "var(--ob-success)" }}>✓ Saved locally</output>
      )}
      <div className="line">
        <span style={{ color: "var(--ob-success)" }}>● Connected</span>
        <span style={{ color: "var(--ob-warning)" }}>▲ Low water</span>
        <span style={{ color: "var(--ob-danger)" }}>× Offline</span>
      </div>
      <button type="button" onClick={() => dialog.current?.showModal()}>
        Inspect protected dialog
      </button>
      <dialog
        ref={dialog}
        aria-label="Protected sample"
        data-ob-ui-protected="true"
      >
        <h2>Protected sample</h2>
        <p>This dialog keeps the built-in colors.</p>
        <button type="button" onClick={() => dialog.current?.close()}>
          Close
        </button>
      </dialog>
    </section>
  )
}

function ToolSamples({
  colors,
  mode,
}: {
  colors: ResolvedTheme
  mode: State["theme"]
}) {
  const { tools } = useAppearance()
  const stock = resolveTheme(mode).tokens
  const palette = (tool: "editor" | "terminal" | "charts") =>
    tools?.[tool] === "palette" ? colors : stock
  const editor = syntaxColors(palette("editor"))
  const term = terminalColors(palette("terminal"))
  const chart = chartColors(palette("charts"))
  const ink = (token: string) =>
    `#${editor.rules.find((r) => r.token === token)?.foreground}`
  return (
    <section className="sample-panel">
      <h2>Tool color samples</h2>
      <small>Unselected tools use the built-in palette.</small>
      <pre
        style={{
          background: editor.colors["editor.background"],
          color: editor.colors["editor.foreground"],
        }}
      >
        <span style={{ color: ink("comment") }}>{"// garden.ts"}</span>
        {"\n"}
        <b style={{ color: ink("keyword") }}>const</b> zone ={" "}
        <span style={{ color: ink("string") }}>"Basil"</span>
        {"\n"}
        <b style={{ color: ink("keyword") }}>const</b> minutes ={" "}
        <span style={{ color: ink("number") }}>12</span>
      </pre>
      <pre style={{ background: term.background, color: term.foreground }}>
        $ check sensors{"\n"}
        <span style={{ color: term.green }}>✓ moisture</span>
        {"  "}
        <span style={{ color: term.yellow }}>! light</span>
        {"  "}
        <span style={{ color: term.red }}>× wind</span>
      </pre>
      <figure style={{ background: chart.background, color: chart.text }}>
        <figcaption>Daily water use · litres</figcaption>
        <div className="sample-chart">
          {[32, 68, 44, 89, 71, 54, 41].map((n, i) => (
            <div key={n} style={{ height: n, background: chart.palette[i] }}>
              <span>{n}</span>
            </div>
          ))}
        </div>
      </figure>
    </section>
  )
}

function Colors({ colors }: { colors: ResolvedTheme }) {
  return (
    <section className="sample-panel">
      <h2>Public colors</h2>
      <div className="sample-colors">
        {THEME_KEYS.map((key) => (
          <div key={key}>
            <i style={{ background: colors[key] }} />
            <span>{key}</span>
            <code>{colors[key]}</code>
          </div>
        ))}
      </div>
    </section>
  )
}

export function Stage({
  catalog,
  state,
  change,
}: {
  catalog: Catalog
  state: State
  change: (patch: Change) => void
}) {
  const { theme, view } = state
  const [forced, setForced] = useState(
    () => matchMedia("(forced-colors: active)").matches,
  )
  const [enabledSound, setSound] = useState<string>()
  const {
    styles,
    [theme]: { tokens },
  } = resolveStudio(catalog, forced ? { ...state, selection: {} } : state)
  const sound = !!styles.sounds && enabledSound === styles.sounds.id
  useLayoutEffect(() => {
    if (!sound && enabledSound) setSound(undefined)
  }, [sound, enabledSound])
  const root = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const q = matchMedia("(forced-colors: active)")
    const sync = () => setForced(q.matches)
    q.addEventListener("change", sync)
    return () => q.removeEventListener("change", sync)
  }, [])
  useLayoutEffect(() => {
    const html = document.documentElement
    html.dataset.theme = theme
    html.style.colorScheme = theme
    html.toggleAttribute("data-ob-custom-colors", !forced)
    return applyShellColors(html.style, tokens)
  }, [theme, tokens, forced])
  useLayoutEffect(() => {
    const stage = root.current
    if (!stage) return
    const report = () => {
      const active = stage.querySelector<HTMLElement>(
        "[data-scene]:not([hidden])",
      )
      const overflow = [stage, active, active?.firstElementChild].some(
        (el) => el && el.scrollWidth > el.clientWidth + 1,
      )
      stage.dataset.overflow = String(overflow)
      if (parent !== window)
        parent.postMessage(
          { type: "studio-size", overflow, forced },
          location.origin,
        )
    }
    const observer = new ResizeObserver(report)
    observer.observe(stage)
    report()
    return () => observer.disconnect()
  })
  return (
    <AppearanceContext.Provider value={{ ...styles, audioEnabled: sound }}>
      <AppearanceStage />
      <div
        ref={root}
        className="sample"
        data-view={view}
        data-mode={theme}
        data-forced-colors={forced}
      >
        {forced && <output>Forced colors active · theme bypassed</output>}
        <header className="ob-header">
          <div className="ob-header-brand">
            <AppearanceBrand />
          </div>
          <small>Local preview</small>
          {styles.sounds && (
            <button
              type="button"
              aria-pressed={sound}
              onClick={() => setSound(sound ? undefined : styles.sounds?.id)}
            >
              Sound {sound ? "on" : "off"}
            </button>
          )}
          {sound &&
            styles.sounds &&
            styles.sounds.events !== "navigation" &&
            styles.sounds.events && (
              <button type="button" onClick={() => playNotifySound("reply")}>
                Test cue
              </button>
            )}
        </header>
        <nav className="ob-side-nav" aria-label="Components">
          {views.map((v) => (
            <button
              type="button"
              className={`ob-nav-item ${view === v ? "ob-nav-active" : ""}`}
              key={v}
              aria-pressed={v === view}
              onClick={() => change({ view: v })}
            >
              <span className="ob-nav-label">
                {v[0].toUpperCase() + v.slice(1)}
              </span>
            </button>
          ))}
        </nav>
        <div data-scene="chat" hidden={view !== "chat"}>
          <Chat />
        </div>
        <div data-scene="desktop" hidden={view !== "desktop"}>
          <Desktop />
        </div>
        <div data-scene="controls" hidden={view !== "controls"}>
          <Controls active={view === "controls"} />
        </div>
        <div data-scene="tools" hidden={view !== "tools"}>
          <ToolSamples colors={tokens} mode={theme} />
        </div>
        <div data-scene="colors" hidden={view !== "colors"}>
          <Colors colors={tokens} />
        </div>
      </div>
    </AppearanceContext.Provider>
  )
}
