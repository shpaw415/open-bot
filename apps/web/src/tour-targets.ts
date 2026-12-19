import { dashboardMap } from "../../../packages/plugin-kit/src/tour-map"
import type {
  PluginControlMeta,
  Progress,
  Step,
} from "../../../packages/plugin-kit/src/tours"

// When a resumed editor no longer exists, return to the step that opens it.
// Only guide the user to that control; never dispatch an action on their behalf.
export function prerequisiteIndex(
  steps: Step[],
  index: number,
  pluginControls?: Record<string, PluginControlMeta>,
) {
  const step = steps[index]
  if (!step?.target || step.open) return index
  const owner = /^\/([a-z0-9-]+):/.exec(step.page)?.[1]
  const keyOf = (target: string) =>
    owner ? `plugin.${owner}.${target}` : target
  const lookup = (target: string) =>
    owner ? pluginControls?.[keyOf(target)] : dashboardMap.get(target)
  const current = lookup(step.target)
  if (!current?.requires?.length) return index
  const needs = new Set<string>()
  const queue = [...current.requires]
  while (queue.length) {
    const id = queue.pop()!
    if (needs.has(id)) continue
    needs.add(id)
    const meta = owner ? pluginControls?.[id] : dashboardMap.get(id)
    for (const parent of meta?.requires ?? []) queue.push(parent)
  }
  let opener = index
  for (let i = index - 1; i >= 0; i--) {
    const prior = steps[i]
    if (prior.page !== step.page) break
    const priorTargets = [prior.target, ...(prior.targets ?? [])].filter(
      (t): t is string => Boolean(t),
    )
    if (!priorTargets.length) break
    const controls = priorTargets.map((target) => ({
      target,
      control: lookup(target),
    }))
    if (controls.some(({ control }) => !control || control.risk !== "none"))
      break
    if (
      controls.some(
        ({ target, control }) =>
          needs.has(keyOf(target)) &&
          (control?.action === "click" ||
            control?.action === "select" ||
            control?.action === "toggle"),
      )
    )
      opener = i
  }
  return opener
}

export function automationGroup(steps: Step[], index: number) {
  while (
    index > 0 &&
    steps[index - 1].page === "/automations?job=new" &&
    steps[index - 1].target !== "job.create"
  )
    index--
  return index
}

export type Box = { x: number; y: number; width: number; height: number }
export function matchesTourPage(
  step: Pick<Step, "page" | "thread">,
  here = location,
) {
  const [path, query] = step.page.split("?")
  let actualPath = here.pathname
  try {
    actualPath = decodeURIComponent(actualPath)
  } catch {}
  actualPath = actualPath.replace(/\/+$/, "") || "/"
  if (path !== actualPath) return false
  const wanted = new URLSearchParams(query),
    actual = new URLSearchParams(here.search)
  if (step.thread && step.thread !== actual.get("thread")) return false
  if (path === "/automations" && actual.get("job") !== wanted.get("job"))
    return false
  if (path.includes(":") && actual.get("obpath") !== wanted.get("obpath"))
    return false
  return !wanted.has("tab") || actual.get("tab") === wanted.get("tab")
}
export function resumeIndex(all: Step[], path: Step[], id?: string) {
  const saved = all.findIndex((s) => s.id === id)
  if (saved < 0) return 0
  const next = path.findIndex(
    (s) => all.findIndex((a) => a.id === s.id) >= saved,
  )
  return next < 0 ? path.length - 1 : next
}

function filled(node: HTMLElement) {
  const editable =
    "input:not([type=hidden]),textarea,select,[contenteditable=true]"
  const field = node.matches(editable)
    ? node
    : node.querySelector<HTMLElement>(editable)
  if (!field) return false
  if (
    field instanceof HTMLInputElement ||
    field instanceof HTMLTextAreaElement ||
    field instanceof HTMLSelectElement
  )
    return !!field.value.trim() && field.validity.valid
  return !!field.textContent?.trim()
}

export function cycleFocus(e: KeyboardEvent, roots: HTMLElement[]) {
  const selector =
    "button,a[href],input,textarea,select,[tabindex],[contenteditable=true]"
  const items = roots
    .flatMap((root) => [root, ...root.querySelectorAll<HTMLElement>(selector)])
    .filter(
      (el) =>
        el.matches(selector) &&
        el.tabIndex >= 0 &&
        !el.matches(":disabled") &&
        !el.closest("[inert],[hidden]") &&
        el.getClientRects().length &&
        getComputedStyle(el).visibility !== "hidden",
    )
  e.preventDefault()
  e.stopImmediatePropagation()
  const i = items.indexOf(document.activeElement as HTMLElement)
  const next = e.shiftKey
    ? i <= 0
      ? items.length - 1
      : i - 1
    : (i + 1) % items.length
  ;(items[next] ?? roots[0])?.focus()
}
export function visitPath(
  steps: Step[],
  admin: boolean,
  team: boolean,
  mobile: boolean,
) {
  const flags = { admin, team, mobile, desktop: !mobile, personal: !team }
  const path: Step[] = []
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i],
      match = !step.when || flags[step.when]
    if (match) path.push(step)
    const next = match ? step.next : step.alternate
    if (next) i = Math.max(i, steps.findIndex((s) => s.id === next) - 1)
  }
  return path
}
export function clip(box: number[], frame: Box): Box | null {
  if (!Array.isArray(box) || box.length !== 4 || !box.every(Number.isFinite))
    return null
  const [l, t, w, h] = box,
    x = Math.max(0, l),
    y = Math.max(0, t)
  const width = Math.min(frame.width, l + w) - x,
    height = Math.min(frame.height, t + h) - y
  return width > 0 && height > 0
    ? { x: frame.x + x, y: frame.y + y, width, height }
    : null
}
export const frames = () =>
  Array.from(
    document.querySelectorAll<HTMLIFrameElement>("iframe[data-tour-frame]"),
  )
export function watchTargets(
  step: Step,
  owner: string | undefined,
  mode: Progress["mode"],
  render: (b: Box[]) => void,
  advance: () => void,
  missing: () => void,
  confirmInput: (ready: boolean) => void,
  weekly = false,
  strict = false,
) {
  const demo = mode === "show",
    within = owner && step.page.startsWith(`/${owner}:`)
  const names = [step.target ?? "page", ...(step.targets ?? [])]
  const nonce = () => crypto.getRandomValues(new Uint32Array(4)).join("-")
  let token = nonce(),
    frame: HTMLIFrameElement | undefined,
    relative: number[][] = [],
    nodes: HTMLElement[] = [],
    last = "",
    lost = Date.now(),
    failed = false
  const ctl = new AbortController(),
    opts = { signal: ctl.signal, capture: true }
  const opened = new Set<HTMLDetailsElement>()
  const stop = () =>
    frame?.contentWindow?.postMessage(
      { source: "open-bot-shell", type: "ob-tour-watch", stop: true, token },
      "*",
    )
  const resetFrame = () => {
    relative = []
    token = nonce()
    lost = Date.now()
    confirmInput(false)
  }
  let composing = false,
    availableHeight = 0
  function validate() {
    if (weekly && step.target === "job.when") {
      confirmInput(
        nodes[0]
          ?.closest("[role=dialog]")
          ?.querySelector<HTMLElement>('[data-ob-tour="job.cron"]')?.dataset
          .weeklyExample === "true",
      )
      return
    }
    confirmInput(
      !composing && nodes.length === names.length && nodes.every(filled),
    )
  }
  function measure() {
    let boxes: Box[] = []
    if (matchesTourPage(step)) {
      if (step.open === "details")
        for (const el of document.querySelectorAll<HTMLDetailsElement>(
          "#ob-main details:not([open])",
        )) {
          if (
            Array.from(el.querySelectorAll<HTMLElement>("[data-ob-tour]")).some(
              (n) => names.includes(n.dataset.obTour ?? ""),
            )
          ) {
            opened.add(el)
            el.open = true
          }
        }
      if (within) {
        const path = new URLSearchParams(location.search).get("obpath")
        let tabKey = location.pathname.slice(1)
        try {
          tabKey = decodeURIComponent(tabKey)
        } catch {}
        tabKey = tabKey.replace(/\/+$/, "")
        const current = frames().find(
          (f) =>
            f.dataset.tourFrame === owner &&
            f.dataset.tourTab === tabKey &&
            (!path || f.dataset.tourPath === path) &&
            f.closest("#ob-main") &&
            f.getClientRects().length,
        )
        if (frame !== current) {
          stop()
          frame?.removeEventListener("load", resetFrame)
          frame = current
          resetFrame()
          frame?.addEventListener("load", resetFrame, { signal: ctl.signal })
        }
        if (frame) {
          if (!relative.length)
            frame.contentWindow?.postMessage(
              {
                source: "open-bot-shell",
                type: "ob-tour-watch",
                token,
                names,
                strict,
                scroll: mode !== "explore",
                step: step.id,
                demo,
                restrict: mode === "guide" && step.restrict,
                callback: mode === "explore" ? undefined : step.callback,
                waitCallback: step.advance === "event",
                waitInput: mode === "guide" && step.advance === "input",
                sample: demo ? step.sample : undefined,
              },
              "*",
            )
          const r = frame.getBoundingClientRect()
          boxes = relative.map((b) => clip(b, r)).filter((b): b is Box => !!b)
        }
      } else {
        const next = names.map((n) =>
          Array.from(
            document.querySelectorAll<HTMLElement>("[data-ob-tour]"),
          ).find(
            (el) =>
              el.dataset.obTour === n &&
              (!el.dataset.tourOwner || el.dataset.tourOwner === owner) &&
              !el.closest("#ob-main-2") &&
              el.getClientRects().length,
          ),
        )
        if (weekly && step.target === "job.when" && next[0]) {
          const cron = next[0]
            .closest("[role=dialog]")
            ?.querySelector<HTMLElement>('[data-ob-tour="job.cron"]')
          if (cron) next[0] = cron
        }
        if (
          !strict &&
          !next[0] &&
          [
            "apps.search",
            "home.start",
            "home.prompt",
            "projects.add",
            "chat.tools",
          ].includes(names[0])
        )
          next[0] = document.getElementById("ob-main") ?? undefined
        const height =
          innerWidth < 900
            ? document.querySelector(".tour-card")?.getBoundingClientRect().top
            : 0
        if (next[0] && (next[0] !== nodes[0] || height !== availableHeight)) {
          availableHeight = height ?? 0
          if (mode !== "explore" || step.target === "job.when")
            next[0].scrollIntoView?.({ block: "center", inline: "nearest" })
        }
        nodes = next.filter((n): n is HTMLElement => !!n)
        if (mode === "guide" && step.advance === "input") validate()
        boxes = nodes
          .map((n) => {
            const r = n.getBoundingClientRect()
            if (
              !(
                n instanceof HTMLInputElement ||
                n instanceof HTMLTextAreaElement
              )
            )
              return r
            const label = n.labels?.[0]?.getBoundingClientRect()
            if (!label?.height || label.top >= r.top || r.top - label.top > 48)
              return r
            return {
              x: r.x,
              y: label.top,
              width: r.width,
              height: r.bottom - label.top,
            }
          })
          .filter((r) => r.width && r.height)
      }
    } else {
      nodes = []
      if (frame) {
        stop()
        frame.removeEventListener("load", resetFrame)
        frame = undefined
        resetFrame()
      }
      if (step.advance === "input") confirmInput(false)
    }
    if (boxes.length !== names.length) boxes = []
    const key = JSON.stringify(boxes)
    if (key !== last) {
      render(boxes)
      last = key
    }
    if (boxes.length) lost = Date.now()
    else if (
      !failed &&
      step.navigate !== "manual" &&
      Date.now() - lost > (within ? 12000 : 3500)
    ) {
      failed = true
      missing()
    }
  }
  window.addEventListener(
    "message",
    (e) => {
      const d = e.data
      if (
        !frame?.isConnected ||
        !matchesTourPage(step) ||
        frame.contentWindow !== e.source ||
        d?.source !== "open-bot-frame" ||
        d.type !== "ob-tour-report" ||
        d.token !== token
      )
        return
      if (
        d.kind === "measure" &&
        Array.isArray(d.boxes) &&
        d.boxes.length <= names.length
      )
        relative = d.boxes
      if (d.kind === "error") {
        failed = true
        missing()
        return
      }
      if (failed || mode !== "guide") return
      if (step.advance === "input" && d.kind === "input")
        confirmInput(d.complete === true)
      if (step.advance === d.kind && ["click", "event"].includes(d.kind))
        advance()
    },
    opts,
  )
  function interact(e: Event) {
    const el = e.target
    if (!(el instanceof Element)) return
    if (
      e instanceof KeyboardEvent &&
      e.key === "Tab" &&
      mode === "guide" &&
      step.restrict &&
      !within
    ) {
      const card = document.querySelector<HTMLElement>(".tour-card")
      if (card) cycleFocus(e, [card, ...nodes])
      return
    }
    if (el.closest(".ob-tour")) return
    const hit = nodes.some((n) => n.contains(el))
    if (e instanceof KeyboardEvent && ["Escape", "Tab"].includes(e.key)) return
    if (demo || (mode === "guide" && step.restrict && !hit)) {
      e.stopImmediatePropagation()
      e.preventDefault()
      return
    }
    if (mode !== "guide" || !hit || !matchesTourPage(step)) return
    if (e.type === "click" && step.advance === "click") advance()
    if (
      step.advance === "input" &&
      ["input", "compositionstart", "compositionend"].includes(e.type)
    ) {
      composing =
        e.type === "compositionstart" || !!(e as InputEvent).isComposing
      validate()
    }
  }
  for (const type of [
    "pointerdown",
    "click",
    "beforeinput",
    "input",
    "compositionstart",
    "compositionend",
    "submit",
    "keydown",
  ])
    window.addEventListener(type, interact, opts)
  if (
    !within &&
    (step.target === "job.form" || step.target === "job.create") &&
    step.advance === "event" &&
    mode === "guide"
  )
    window.addEventListener(
      "ob-tour-job-created",
      (e) => {
        if (
          nodes.some(
            (n) => n.closest("[role=dialog]") === (e as CustomEvent).detail,
          )
        )
          advance()
      },
      opts,
    )
  if (step.page === "/chat" && step.advance === "event" && mode === "guide")
    window.addEventListener(
      "ob-tour-idle",
      (e) => {
        const session = new URLSearchParams(location.search).get("thread")
        if (
          session &&
          matchesTourPage(step) &&
          nodes.length &&
          (e as CustomEvent).detail === session
        )
          advance()
      },
      opts,
    )
  measure()
  const timer = setInterval(measure, 120)
  let observer: MutationObserver | undefined
  if (!within && typeof MutationObserver !== "undefined") {
    const host = document.querySelector(".ob-split-row")
    if (host) {
      observer = new MutationObserver(() => {
        if (!nodes.length) measure()
      })
      observer.observe(host, { childList: true, subtree: true })
    }
  }
  return () => {
    clearInterval(timer)
    observer?.disconnect()
    ctl.abort()
    stop()
    for (const el of opened) el.open = false
  }
}
