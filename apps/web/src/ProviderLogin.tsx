import Alert from "@shpaw415/mui-lite/Alert"
import Button from "@shpaw415/mui-lite/Button"
import type { Terminal } from "@xterm/xterm"
import { useEffect, useRef, useState } from "react"
import { api } from "./api"
import { vncFrameSrc } from "./chat-view"
import {
  CheckCircleIcon,
  CheckIcon,
  ContentCopyIcon,
  OpenInNewIcon,
  RefreshIcon,
} from "./icons"
import {
  friendlyLinkLabel,
  providerBrandName,
  providerKeyUrl,
  providerVisual,
  rankAuthLinks,
  remoteMethods,
} from "./provider-brands"
import TextField from "./TextField"
import "./provider-form.css"
import { VaultOverrideCheckbox } from "./vault-lock"
import "@xterm/xterm/css/xterm.css"

export type LoginChoice = {
  label: string
  active: boolean
  send: string
}

export type LoginConfirm =
  | { kind: "enter"; label: string }
  | { kind: "yesno"; label: string; defaultYes: boolean }

export type LoginPromptState = {
  device: string | undefined
  key: boolean
  code: boolean
  choices?: { question?: string; items: LoginChoice[] }
  confirm?: LoginConfirm
  customPrompt?: { label: string }
  statusHint?: { kind: "loading" | "error" | "done"; message: string }
}

const BOX_ONLY_LINE = /^[│┃┆┇┊┋├┝┞┟┠┡┢┣┤╰└┌┐╯─━═┄┅┈┉•·_\s]+$/
const BOX_PREFIX = /^[│┃┆┇┊┋├┝┠┣╰└┌┐╯─━═◇◆●○◉◯❯›▸▶?\s]+/
const NON_DEVICE_CODES = new Set([
  "SIGN-IN",
  "LOG-IN",
  "ONE-TIME",
  "OPEN-BOT",
  "API-KEY",
  "CLAUDE-CODE",
  "MUSE-CODE",
  "UTF-8",
  "CTRL-C",
])

function cleanPromptLine(line: string): string {
  return line
    .replace(BOX_PREFIX, "")
    .replace(/[│┃]+$/, "")
    .trim()
}

function extractDeviceCode(text: string): string | undefined {
  if (!/\b(?:code|one-time|activation|verify|device)\b/i.test(text)) {
    return undefined
  }
  // Some issuers print an ungrouped code on the next line. Require an
  // explicit code cue so a random word in the terminal cannot become a code.
  const plain =
    /\b(?:device|activation|one-time|verification|enter (?:this|the)) code\s*[:：]\s*(?:[│┃]\s*)?([A-Z0-9]{6,12})\b(?!-)/i.exec(
      text,
    )?.[1]
  if (plain && /^[A-Z0-9]+$/.test(plain) && /\d/.test(plain)) return plain
  const matches = text.matchAll(
    /(?:^|[\s:([`"'│])([A-Z0-9]{3,6}-[A-Z0-9]{3,6})(?=$|[\s.,;:)\]`"'│])/g,
  )
  for (const match of matches) {
    const candidate = match[1]
    if (!candidate) continue
    if (NON_DEVICE_CODES.has(candidate)) continue
    // Require at least one digit or 4+ chars per half so ordinary uppercase
    // hyphenated words aren't mistaken for device codes.
    const [left = "", right = ""] = candidate.split("-")
    if (/\d/.test(candidate) || (left.length >= 4 && right.length >= 4)) {
      return candidate
    }
  }
  return undefined
}

function isMenuFooterHint(line: string): boolean {
  const cleaned = cleanPromptLine(line)
  if (!cleaned) return true
  return /^(?:use\s+(?:arrow|↑|↓)|press\s+|↑|↓|arrow\s+keys|enter\s+to|esc\s+to|space\s+to|move|navigate|\(?ctrl\+c)/i.test(
    cleaned,
  )
}

function menuIsActiveAtBottom(tail: string[], lastItemIdx: number): boolean {
  const trailing = tail.slice(lastItemIdx + 1)
  return trailing.length <= 2 && trailing.every(isMenuFooterHint)
}

function extractChoices(
  lines: string[],
  hasDevice: boolean,
): { question?: string; items: LoginChoice[] } | undefined {
  const tail = lines.slice(-14)

  // 1) Cursor-style menus: @clack/prompts (● / ○) or inquirer/ink (❯ / › / ▸).
  const radioItems: { index: number; active: boolean; label: string }[] = []
  for (let i = 0; i < tail.length; i++) {
    const raw = tail[i]?.replace(/^[│┃\s]+/, "") ?? ""
    const activeMatch = /^(?:●|◉|❯|›|▸|▶)\s+(.+)$/.exec(raw)
    const inactiveMatch = /^(?:○|◯)\s+(.+)$/.exec(raw)
    if (activeMatch?.[1]) {
      radioItems.push({ index: i, active: true, label: activeMatch[1].trim() })
    } else if (inactiveMatch?.[1]) {
      radioItems.push({
        index: i,
        active: false,
        label: inactiveMatch[1].trim(),
      })
    }
  }
  const lastRadioIdx = radioItems[radioItems.length - 1]?.index ?? -1
  if (
    radioItems.length >= 2 &&
    radioItems.some((item) => item.active) &&
    menuIsActiveAtBottom(tail, lastRadioIdx)
  ) {
    const firstIdx = radioItems[0]?.index ?? 0
    const activePos = radioItems.findIndex((item) => item.active)
    const questionLine = tail
      .slice(0, firstIdx)
      .reverse()
      .map(cleanPromptLine)
      .find((line) => line.length > 0 && !/^(?:use|press)\s+/i.test(line))
    return {
      question: questionLine,
      items: radioItems.map((item, idx) => {
        const delta = idx - activePos
        const arrows =
          delta > 0
            ? "\x1b[B".repeat(delta)
            : delta < 0
              ? "\x1b[A".repeat(-delta)
              : ""
        return {
          label: item.label,
          active: item.active,
          send: `${arrows}\r`,
        }
      }),
    }
  }

  // 2) Arrow-only active marker with indented sibling items (e.g. "❯ Option A"
  // followed by "  Option B").
  let arrowPos = -1
  for (let i = tail.length - 1; i >= 0; i--) {
    if (/^[│┃\s]*(?:❯|▸|▶)\s+\S/.test(tail[i] ?? "")) {
      arrowPos = i
      break
    }
  }
  if (arrowPos >= 0) {
    const group: { index: number; active: boolean; label: string }[] = []
    let start = arrowPos
    while (
      start > 0 &&
      /^[│┃\s]{2,}\S/.test(tail[start - 1] ?? "") &&
      !/[?:]$/.test(cleanPromptLine(tail[start - 1] ?? "")) &&
      !isMenuFooterHint(tail[start - 1] ?? "")
    ) {
      start--
    }
    let end = arrowPos
    while (
      end + 1 < tail.length &&
      /^[│┃\s]{2,}\S/.test(tail[end + 1] ?? "") &&
      !isMenuFooterHint(tail[end + 1] ?? "")
    ) {
      end++
    }
    for (let i = start; i <= end; i++) {
      const label = cleanPromptLine(tail[i] ?? "")
      if (!label) continue
      group.push({ index: i, active: i === arrowPos, label })
    }
    if (group.length >= 2 && menuIsActiveAtBottom(tail, end)) {
      const activeIdx = group.findIndex((item) => item.active)
      const questionLine = tail
        .slice(0, start)
        .reverse()
        .map(cleanPromptLine)
        .find((line) => line.length > 0 && !/^(?:use|press)\s+/i.test(line))
      return {
        question: questionLine,
        items: group.map((item, idx) => {
          const delta = idx - activeIdx
          const arrows =
            delta > 0
              ? "\x1b[B".repeat(delta)
              : delta < 0
                ? "\x1b[A".repeat(-delta)
                : ""
          return {
            label: item.label,
            active: item.active,
            send: `${arrows}\r`,
          }
        }),
      }
    }
  }

  // 3) Numbered menus ("1. Sign in with ChatGPT", "2. Use API key") — only
  // when there's a selection cue and no device code so numbered instructions
  // like "1. Open the link / 2. Enter the code" are never misread as a menu.
  if (!hasDevice) {
    const numbered: { index: number; num: string; label: string }[] = []
    for (let i = 0; i < tail.length; i++) {
      const cleaned = cleanPromptLine(tail[i] ?? "")
      const match = /^(?:\[(\d)\]|(\d)[.)])\s+(.+)$/.exec(cleaned)
      const num = match?.[1] ?? match?.[2]
      const label = match?.[3]?.trim()
      if (num && label) numbered.push({ index: i, num, label })
    }
    const lastNumIdx = numbered[numbered.length - 1]?.index ?? -1
    const header = tail
      .slice(0, numbered[0]?.index ?? 0)
      .map(cleanPromptLine)
      .join(" ")
    const footer = tail
      .slice(lastNumIdx + 1)
      .map(cleanPromptLine)
      .join(" ")
    const hasCue =
      /\b(?:select|choose|pick|which|method|option|how would you like|enter (?:a )?(?:choice|number))\b/i.test(
        `${header} ${footer}`,
      )
    if (numbered.length >= 2 && hasCue && tail.length - 1 - lastNumIdx <= 2) {
      const questionLine = tail
        .slice(0, numbered[0]?.index ?? 0)
        .reverse()
        .map(cleanPromptLine)
        .find((line) => line.length > 0)
      return {
        question: questionLine,
        items: numbered.map((item, idx) => ({
          label: item.label,
          active: idx === 0,
          send: `${item.num}\r`,
        })),
      }
    }
  }

  return undefined
}

function extractConfirm(lines: string[]): LoginConfirm | undefined {
  const recent = lines.slice(-3).map(cleanPromptLine).filter(Boolean)
  const joined = recent.join(" ")
  if (!joined) return undefined

  if (/\b(?:press|hit)\s+(?:enter|return|any key)\b/i.test(joined)) {
    return { kind: "enter", label: recent[recent.length - 1] ?? joined }
  }
  const yn = /\((Y\/n|y\/N|yes\/no|y\/n)\)\s*[?:]*$/i.exec(joined)
  if (yn) {
    const label = joined.replace(yn[0], "").trim()
    return {
      kind: "yesno",
      label,
      defaultYes: yn[1] === "Y/n",
    }
  }
  return undefined
}

function extractCustomPrompt(
  lines: string[],
  hasUrl: boolean,
): { label: string } | undefined {
  if (hasUrl) return undefined
  const recent = lines.slice(-3)
  const last = recent[recent.length - 1] ?? ""
  const prev = recent[recent.length - 2] ?? ""
  const candidate = cleanPromptLine(last) || cleanPromptLine(prev)
  if (!candidate || candidate.length > 90) return undefined
  // Skip status messages, greetings, or URL hints.
  if (
    /\b(?:waiting|loading|opening|preparing|signed in|logged in|listening|connecting|error|failed)\b/i.test(
      candidate,
    )
  ) {
    return undefined
  }
  const isClackPrompt = /^[│┃\s]*◆\s+/.test(last) || /^[│┃\s]*◆\s+/.test(prev)
  const isExplicitPrompt =
    /(?:^|\b)(?:enter|paste|provide|input)\s+(?:your\s+)?[a-z0-9 _-]{2,40}[:…]?$/i.test(
      candidate,
    ) ||
    /(?:url|endpoint|region|project|account id|resource|deployment|workspace|organization|token)\s*[:…]$/i.test(
      candidate,
    )
  if (isClackPrompt || isExplicitPrompt) {
    return { label: candidate.replace(/[:…]+$/, "").trim() }
  }
  return undefined
}

function extractStatusHint(
  lines: string[],
): LoginPromptState["statusHint"] | undefined {
  const recent = lines.slice(-4).map(cleanPromptLine).filter(Boolean)
  const text = recent.join(" ")
  if (!text) return undefined
  if (/already signed in|already logged in/i.test(text)) {
    return { kind: "done", message: recent[recent.length - 1] ?? text }
  }
  if (/loading the models|fetching models|discovering models/i.test(text)) {
    return { kind: "loading", message: "Loading the models in your plan…" }
  }
  if (
    /invalid api key|authentication failed|access denied|expired|not installed/i.test(
      text,
    )
  ) {
    const errLine =
      recent.find((l) =>
        /invalid|failed|denied|expired|not installed|error/i.test(l),
      ) ?? text
    return { kind: "error", message: errLine.slice(0, 140) }
  }
  return undefined
}

export function loginPrompt(screen: string): LoginPromptState {
  const hasUrl = /https?:\/\/\S+/.test(screen)
  const text = screen.replace(/https?:\/\/\S+/g, "")
  const device = extractDeviceCode(text)
  const meaningful = text
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.trim() !== "" && !BOX_ONLY_LINE.test(line))
  const choices = extractChoices(meaningful, !!device)
  const last = meaningful.slice(-2).map(cleanPromptLine).join(" ")
  const key =
    !choices &&
    /(?:enter|paste|provide).*api[ -]?key|api[ -]?key\s*[:…]?$/i.test(last)
  const code =
    !choices &&
    /(?:paste|enter).*code.*here|(?:paste|enter) (?:the )?(?:authorization |authentication |verification )?code\s*[:…]?/i.test(
      last,
    )
  const confirm =
    !key && !code && !choices ? extractConfirm(meaningful) : undefined
  const customPrompt =
    !key && !code && !choices && !confirm && !device
      ? extractCustomPrompt(meaningful, hasUrl)
      : undefined
  const statusHint = extractStatusHint(meaningful)
  return {
    device,
    key,
    code,
    ...(choices ? { choices } : {}),
    ...(confirm ? { confirm } : {}),
    ...(customPrompt ? { customPrompt } : {}),
    ...(statusHint ? { statusHint } : {}),
  }
}

function extractLocalCallbackCandidate(raw: string): string | null {
  const match = raw.match(/http:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):\d+\S*/i)
  return match ? match[0].replace(/[.,;:!?'")]+$/, "") : null
}

type LoginProps = {
  id: string
  provider: string
  providerName?: string
  fr: boolean
  onExit: (success: boolean) => void
  onRestart?: () => void
}

export function ProviderLogin(props: LoginProps) {
  return <LoginSession key={`${props.id}:${props.provider}`} {...props} />
}

function LoginSession({
  id,
  provider,
  providerName,
  fr,
  onExit,
  onRestart,
}: LoginProps) {
  const host = useRef<HTMLDivElement>(null)
  const socket = useRef<WebSocket | null>(null)
  const exit = useRef(onExit)
  exit.current = onExit
  const [links, setLinks] = useState<string[]>([])
  const [desktop, setDesktop] = useState<Record<string, string>>({})
  const [browserError, setBrowserError] = useState(false)
  const [prompt, setPrompt] = useState<LoginPromptState>({
    key: false,
    code: false,
    device: undefined,
  })
  const [value, setValue] = useState("")
  const [customValue, setCustomValue] = useState("")
  const [address, setAddress] = useState("")
  const [error, setError] = useState(false)
  const [sending, setSending] = useState(false)
  const [sent, setSent] = useState(false)
  const [slow, setSlow] = useState(false)
  const [advanced, setAdvanced] = useState(false)
  const advancedRef = useRef(false)
  advancedRef.current = advanced
  const fitRef = useRef<(() => void) | null>(null)
  const [copied, setCopied] = useState(false)
  const [openedLink, setOpenedLink] = useState(false)
  const [showRedirectHelp, setShowRedirectHelp] = useState(false)
  const [vault, setVault] = useState<"loading" | "error" | boolean>("loading")
  const [override, setOverride] = useState(false)
  const keyPrompt = useRef(false)
  const allowKey = useRef(false)
  const locked = prompt.key && vault !== false && !override
  const visual = providerVisual(provider, providerName ?? provider)
  const brand = providerBrandName(provider) ?? providerName ?? visual.name
  const keyUrl = providerKeyUrl(provider)

  useEffect(() => {
    if (!prompt.key || vault !== "loading") return
    let active = true
    void api<{
      catalog: { id: string; chatProvider: boolean }[]
      entries: { slug: string; hasKey: boolean }[]
    }>("/api/keys")
      .then(({ catalog, entries }) => {
        if (!active) return
        const found =
          catalog.some((item) => item.id === provider && item.chatProvider) &&
          entries.some((item) => item.slug === provider && item.hasKey)
        allowKey.current = !found
        setVault(found)
      })
      .catch(() => {
        if (active) setVault("error")
      })
    return () => {
      active = false
    }
  }, [provider, prompt.key, vault])

  useEffect(() => {
    const node = host.current
    if (!node) return
    let stopped = false
    let term: Terminal | undefined
    let observer: ResizeObserver | undefined
    const timer = setTimeout(() => setSlow(true), 8000)
    function end(ok: boolean) {
      if (!stopped) {
        stopped = true
        exit.current(ok)
      }
    }
    async function open(element: HTMLDivElement) {
      const [{ Terminal }, { FitAddon }] = await Promise.all([
        import("@xterm/xterm"),
        import("@xterm/addon-fit"),
      ])
      if (stopped) return
      const tty = new Terminal({
        cols: 100,
        rows: 24,
        fontSize: 13,
        scrollback: 200,
      })
      term = tty
      const fit = new FitAddon()
      tty.loadAddon(fit)
      tty.open(element)
      const ws = new WebSocket(
        `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/providers/login/${encodeURIComponent(id)}/tty?cols=100&rows=24`,
      )
      socket.current = ws
      ws.binaryType = "arraybuffer"
      observer = new ResizeObserver(() => {
        if (
          advancedRef.current &&
          element.clientWidth >= 120 &&
          element.clientHeight >= 80
        )
          fit.fit()
      })
      fitRef.current = () => {
        if (element.clientWidth >= 120 && element.clientHeight >= 80) fit.fit()
      }
      observer.observe(element)
      tty.onResize(({ cols, rows }) => {
        if (ws.readyState === 1)
          ws.send(JSON.stringify({ op: "resize", cols, rows }))
      })
      tty.onData((data) => {
        if (keyPrompt.current && !allowKey.current) return
        if (ws.readyState === 1) ws.send(new TextEncoder().encode(data))
      })
      ws.onclose = ws.onerror = () => end(false)
      ws.onmessage = ({ data }) => {
        if (stopped) return
        if (typeof data === "string") {
          try {
            const frame = JSON.parse(data)
            if (frame.op === "exit") end(frame.code === 0)
            if (frame.op === "browser-error") setBrowserError(true)
            if (frame.op === "urls" && Array.isArray(frame.urls)) {
              setDesktop(frame.desktop ?? {})
              setLinks(rankAuthLinks(frame.urls))
            }
          } catch {
            /* Ignore unknown control frames. */
          }
          return
        }
        tty.write(new Uint8Array(data), () => {
          if (stopped) return
          const buffer = tty.buffer.active
          let screen = ""
          for (let i = buffer.baseY; i <= buffer.baseY + buffer.cursorY; i++) {
            const line = buffer.getLine(i)
            if (line)
              screen +=
                (line.isWrapped ? "" : "\n") + line.translateToString(true)
          }
          const next = loginPrompt(screen)
          if (keyPrompt.current !== next.key) {
            keyPrompt.current = next.key
            allowKey.current = false
            setVault("loading")
            setOverride(false)
            setValue("")
          }
          if (next.statusHint?.kind === "error") setSent(false)
          setPrompt(next)
        })
      }
    }
    void open(node).catch(() => end(false))
    return () => {
      stopped = true
      fitRef.current = null
      clearTimeout(timer)
      observer?.disconnect()
      socket.current?.close()
      term?.dispose()
    }
  }, [id])

  useEffect(() => {
    if (advanced) requestAnimationFrame(() => fitRef.current?.())
  }, [advanced])

  const primaryLink = links[0]
  const onDesktop = !!primaryLink && !!desktop[primaryLink]
  const code =
    !onDesktop &&
    ((provider === "antigravity" && links.length > 0) ||
      (prompt.code && !prompt.device))
  const input = prompt.key || code
  const t = (en: string, french: string) => (fr ? french : en)

  function sendRaw(payload: string) {
    const ws = socket.current
    if (ws?.readyState !== 1) return
    ws.send(new TextEncoder().encode(payload))
  }

  async function copyDeviceCode(deviceCode: string) {
    try {
      await navigator.clipboard?.writeText(deviceCode)
      setCopied(true)
      setTimeout(() => setCopied(false), 3500)
    } catch {
      /* Clipboard may be unavailable in restricted contexts; code stays selectable. */
    }
  }

  async function relay(rawUrl = address) {
    const cleaned =
      extractLocalCallbackCandidate(rawUrl.trim()) ?? rawUrl.trim()
    if (!cleaned) return
    setSending(true)
    setError(false)
    try {
      const result = await api<{ status: number; delivered: boolean }>(
        `/api/providers/login/${encodeURIComponent(id)}/callback`,
        { method: "POST", body: JSON.stringify({ url: cleaned }) },
      )
      if (!result.delivered || result.status >= 400) setError(true)
      else {
        setSent(true)
        setAddress("")
        setValue("")
      }
    } catch {
      setError(true)
    } finally {
      setSending(false)
    }
  }

  function submitSecret(e?: React.FormEvent) {
    e?.preventDefault()
    if (locked || !value.trim() || /\p{Cc}/u.test(value)) return
    const trimmed = value.trim()
    // Smart paste: if someone pasted a localhost callback URL into the code
    // box, relay it to the desktop callback server automatically.
    if (code && !prompt.key) {
      const localUrl = extractLocalCallbackCandidate(trimmed)
      if (localUrl) {
        void relay(localUrl)
        return
      }
    }
    if (keyPrompt.current && !allowKey.current) return
    sendRaw(`${trimmed}\r`)
    setValue("")
    setSent(true)
  }

  function submitCustom(e?: React.FormEvent) {
    e?.preventDefault()
    const trimmed = customValue.trim()
    if (!trimmed || /\p{Cc}/u.test(trimmed)) return
    sendRaw(`${trimmed}\r`)
    setCustomValue("")
  }

  function openLink(link: string) {
    const key = desktop[link]
    const target = key
      ? vncFrameSrc(
          `api/providers/login/${encodeURIComponent(id)}/browser/${key}`,
          true,
        )
      : link
    setOpenedLink(true)
    setBrowserError(false)
    window.open(target, "_blank", "noopener,noreferrer")
  }

  const secondaryLinks = links.slice(1)
  const hasInteractiveStep =
    links.length > 0 ||
    input ||
    !!prompt.device ||
    !!prompt.choices ||
    !!prompt.confirm ||
    !!prompt.customPrompt

  return (
    <div
      className="ob-provider-form ob-login-stage"
      data-ob-ui-protected="true"
      style={{ "--ob-brand-accent": visual.accent } as React.CSSProperties}
    >
      {/* Verifying / busy state after submitting a key, code, or callback */}
      {sent && (
        <output className="ob-login-hero ob-login-hero-pulse">
          <div className="ob-login-spinner" aria-hidden="true" />
          <div className="ob-login-hero-text">
            <strong>
              {prompt.statusHint?.kind === "loading"
                ? t(
                    "Loading your available models…",
                    "Chargement de vos modèles…",
                  )
                : t("Checking your sign-in…", "Vérification en cours…")}
            </strong>
            <span>
              {t(
                `Just a moment while we connect ${brand}.`,
                `Un instant pendant que nous connectons ${brand}.`,
              )}
            </span>
          </div>
        </output>
      )}

      {/* Preparing state before the service prints its first link or prompt */}
      {!sent && !hasInteractiveStep && (
        <output className="ob-login-hero">
          <div className="ob-login-spinner" aria-hidden="true" />
          <div className="ob-login-hero-text">
            <strong>
              {prompt.statusHint?.kind === "loading"
                ? t(
                    "Loading your available models…",
                    "Chargement de vos modèles…",
                  )
                : prompt.statusHint?.kind === "done"
                  ? t("Finishing connection…", "Finalisation de la connexion…")
                  : slow
                    ? t(
                        "Taking a little longer than usual…",
                        "Cela prend un peu plus de temps que prévu…",
                      )
                    : t(`Getting ${brand} ready…`, `Préparation de ${brand}…`)}
            </strong>
            <span>
              {slow
                ? t(
                    "Some services need a few extra seconds to wake up. You can keep waiting or start fresh.",
                    "Certains services mettent quelques secondes à répondre. Vous pouvez patienter ou recommencer.",
                  )
                : t(
                    "Your sign-in link will appear right here in a moment.",
                    "Votre lien de connexion va apparaître ici dans un instant.",
                  )}
            </span>
          </div>
          {slow && onRestart && (
            <Button
              size="small"
              variant="outlined"
              startIcon={<RefreshIcon />}
              onClick={onRestart}
            >
              {t("Start over", "Recommencer")}
            </Button>
          )}
        </output>
      )}

      {/* CLI error hint surfaced gently without dumping raw console text */}
      {!sent && prompt.statusHint?.kind === "error" && (
        <Alert severity="warning">{prompt.statusHint.message}</Alert>
      )}

      {/* Interactive choice menu converted into friendly clickable cards */}
      {!sent && !advanced && prompt.choices && (
        <div className="ob-login-card">
          <div className="ob-login-card-title">
            {prompt.choices.question ||
              t(
                "How would you like to sign in?",
                "Comment souhaitez-vous vous connecter ?",
              )}
          </div>
          <div className="ob-login-choices">
            {remoteMethods(prompt.choices.items).map((item) => (
              <button
                key={`${item.label}:${item.send}`}
                type="button"
                className="ob-login-choice-btn"
                onClick={() => sendRaw(item.send)}
              >
                <span>{item.label}</span>
                <span className="ob-login-choice-arrow" aria-hidden="true">
                  →
                </span>
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Yes/No or Press-Enter prompt converted into friendly action buttons */}
      {!sent && !advanced && prompt.confirm && (
        <div className="ob-login-card">
          <div className="ob-login-card-title">{prompt.confirm.label}</div>
          <div className="ob-login-inline-actions">
            {prompt.confirm.kind === "enter" ? (
              <Button variant="contained" onClick={() => sendRaw("\r")}>
                {t("Continue", "Continuer")}
              </Button>
            ) : (
              <>
                <Button
                  variant={prompt.confirm.defaultYes ? "contained" : "outlined"}
                  onClick={() => sendRaw("y\r")}
                >
                  {t("Yes", "Oui")}
                </Button>
                <Button
                  variant={prompt.confirm.defaultYes ? "outlined" : "contained"}
                  onClick={() => sendRaw("n\r")}
                >
                  {t("No", "Non")}
                </Button>
              </>
            )}
          </div>
        </div>
      )}

      {/* Guided step-by-step sign-in flow when a device code or OAuth link appears */}
      {!sent && (prompt.device || primaryLink) && (
        <ol className="ob-login-steps">
          {prompt.device && (
            <li className={`ob-login-step ${copied ? "is-done" : "is-active"}`}>
              <span className="ob-step-badge" aria-hidden="true">
                {copied ? <CheckIcon width={15} height={15} /> : "1"}
              </span>
              <div className="ob-step-body">
                <div className="ob-step-title">
                  {t("Copy your one-time code", "Copiez votre code temporaire")}
                </div>
                <div className="ob-device-code-row">
                  <strong
                    className="ob-device-code"
                    style={{ userSelect: "all" }}
                  >
                    {prompt.device}
                  </strong>
                  <Button
                    size="small"
                    variant={copied ? "outlined" : "contained"}
                    startIcon={
                      copied ? (
                        <CheckIcon width={16} height={16} />
                      ) : (
                        <ContentCopyIcon width={16} height={16} />
                      )
                    }
                    onClick={() => void copyDeviceCode(prompt.device ?? "")}
                  >
                    {copied
                      ? t("Copied!", "Copié !")
                      : t("Copy code", "Copier le code")}
                  </Button>
                </div>
              </div>
            </li>
          )}

          {primaryLink && (
            <li
              className={`ob-login-step ${openedLink ? "is-done" : !prompt.device || copied ? "is-active" : ""}`}
            >
              <span className="ob-step-badge" aria-hidden="true">
                {openedLink ? (
                  <CheckIcon width={15} height={15} />
                ) : prompt.device ? (
                  "2"
                ) : (
                  "1"
                )}
              </span>
              <div className="ob-step-body">
                <div className="ob-step-title">
                  {prompt.device
                    ? t(
                        `Open ${brand} and enter that code`,
                        `Ouvrez ${brand} et entrez ce code`,
                      )
                    : t(
                        `Sign in with your ${brand} account`,
                        `Connectez-vous à votre compte ${brand}`,
                      )}
                </div>
                <div className="ob-step-hint">
                  {onDesktop
                    ? t(
                        "Sign in on the open-bot desktop in a new tab. Keep this page open. Only enter credentials if you trust this host. Return here when the session ends.",
                        "Connectez-vous sur le bureau open-bot dans un nouvel onglet. Gardez cette page ouverte. Saisissez vos identifiants uniquement si vous faites confiance à cet hôte. Revenez ici à la fin de la session.",
                      )
                    : t(
                        "Opens the provider’s website in a new tab on this device.",
                        "Ouvre le site du fournisseur dans un nouvel onglet sur cet appareil.",
                      )}
                </div>
                <div className="ob-login-inline-actions">
                  <Button
                    variant="contained"
                    endIcon={<OpenInNewIcon width={16} height={16} />}
                    onClick={() => {
                      if (prompt.device && !copied) {
                        void copyDeviceCode(prompt.device)
                      }
                      openLink(primaryLink)
                    }}
                  >
                    {onDesktop
                      ? t(
                          "Sign in on the desktop",
                          "Se connecter sur le bureau",
                        )
                      : friendlyLinkLabel(primaryLink, provider, brand, fr)}
                  </Button>
                  {secondaryLinks.map((link) => (
                    <Button
                      key={link}
                      size="small"
                      variant="text"
                      endIcon={<OpenInNewIcon width={14} height={14} />}
                      onClick={() => openLink(link)}
                    >
                      {desktop[link]
                        ? t("Open on desktop", "Ouvrir sur le bureau")
                        : t("Alternate link", "Autre lien")}{" "}
                      ({new URL(link).hostname})
                    </Button>
                  ))}
                </div>
              </div>
            </li>
          )}

          {/* Step 2 / 3: either paste code OR wait automatically */}
          {code && !advanced ? (
            <li className={`ob-login-step ${openedLink ? "is-active" : ""}`}>
              <span className="ob-step-badge" aria-hidden="true">
                {prompt.device ? "3" : "2"}
              </span>
              <div className="ob-step-body">
                <div className="ob-step-title">
                  {t(
                    "Paste the code shown after signing in",
                    "Collez le code affiché après la connexion",
                  )}
                </div>
                <form className="ob-login-inline-form" onSubmit={submitSecret}>
                  <TextField
                    type="password"
                    autoComplete="one-time-code"
                    label={t(
                      "Code from the sign-in page",
                      "Code de la page de connexion",
                    )}
                    value={value}
                    onChange={(e) => setValue(e.currentTarget.value)}
                  />
                  <Button
                    type="submit"
                    variant="contained"
                    disabled={!value.trim() || /\p{Cc}/u.test(value)}
                  >
                    {t("Complete sign-in", "Terminer la connexion")}
                  </Button>
                </form>
              </div>
            </li>
          ) : (
            <li className={`ob-login-step ${openedLink ? "is-active" : ""}`}>
              <span className="ob-step-badge" aria-hidden="true">
                {prompt.device ? (primaryLink ? "3" : "2") : "2"}
              </span>
              <div className="ob-step-body">
                <div className="ob-step-title">
                  {t(
                    "Come right back here when you’re done",
                    "Revenez ici une fois la validation terminée",
                  )}
                </div>
                <output className="ob-step-waiting">
                  <span className="ob-live-dot" aria-hidden="true" />
                  <span>
                    {t(
                      "Listening for confirmation — this window updates automatically!",
                      "En attente de confirmation — cette fenêtre se met à jour toute seule !",
                    )}
                  </span>
                </output>
              </div>
            </li>
          )}
        </ol>
      )}

      {/* Standalone code prompt when no link was printed yet */}
      {code && !primaryLink && !prompt.device && !sent && !advanced && (
        <form className="ob-login-card" onSubmit={submitSecret}>
          <div className="ob-login-card-title">
            {t("Paste your sign-in code", "Collez votre code de connexion")}
          </div>
          <TextField
            type="password"
            autoComplete="one-time-code"
            label={t(
              "Code from the sign-in page",
              "Code de la page de connexion",
            )}
            value={value}
            onChange={(e) => setValue(e.currentTarget.value)}
          />
          <Button
            type="submit"
            variant="contained"
            disabled={!value.trim() || /\p{Cc}/u.test(value)}
          >
            {t("Verify", "Vérifier")}
          </Button>
        </form>
      )}

      {/* API key flow with vault lock guard & direct key-page shortcut */}
      {prompt.key && !sent && !advanced && (
        <form className="ob-login-card" onSubmit={submitSecret}>
          <div className="ob-login-card-title">
            {t(`Paste your ${brand} API key`, `Collez votre clé API ${brand}`)}
          </div>
          <p className="ob-step-hint">
            {t(
              "Your key stays private on your desktop and is never shared.",
              "Votre clé reste privée sur votre environnement et n’est jamais partagée.",
            )}
          </p>
          {keyUrl && (
            <a
              className="ob-login-ext-link"
              href={keyUrl}
              target="_blank"
              rel="noreferrer"
            >
              {t(`Get a key on ${brand}`, `Obtenir une clé sur ${brand}`)}{" "}
              <OpenInNewIcon width={14} height={14} />
            </a>
          )}
          {vault === "error" && (
            <Button size="small" onClick={() => setVault("loading")}>
              {t("Retry vault check", "Revérifier le coffre")}
            </Button>
          )}
          <TextField
            type="password"
            disabled={locked}
            placeholder={
              locked && vault === true
                ? t("Using the vault key", "Clé du coffre utilisée")
                : undefined
            }
            label={t("API key", "Clé API")}
            value={value}
            onChange={(e) => setValue(e.currentTarget.value)}
          />
          {vault === true && (
            <VaultOverrideCheckbox
              label={t("Override API key", "Remplacer la clé API")}
              checked={override}
              onChange={(checked) => {
                allowKey.current = checked
                setOverride(checked)
                setValue("")
              }}
            />
          )}
          <Button
            type="submit"
            variant="contained"
            disabled={locked || !value.trim() || /\p{Cc}/u.test(value)}
          >
            {t(`Connect ${brand}`, `Connecter ${brand}`)}
          </Button>
        </form>
      )}

      {/* Generic custom CLI text prompt (e.g. region, endpoint, account ID) */}
      {prompt.customPrompt && !sent && !advanced && (
        <form className="ob-login-card" onSubmit={submitCustom}>
          <div className="ob-login-card-title">{prompt.customPrompt.label}</div>
          <TextField
            label={prompt.customPrompt.label}
            value={customValue}
            onChange={(e) => setCustomValue(e.currentTarget.value)}
          />
          <Button
            type="submit"
            variant="contained"
            disabled={!customValue.trim() || /\p{Cc}/u.test(customValue)}
          >
            {t("Continue", "Continuer")}
          </Button>
        </form>
      )}

      {browserError && (
        <Alert severity="error">
          {t(
            "The desktop browser couldn’t start. Close any other sign-in tab and try again.",
            "Le navigateur du bureau n’a pas pu démarrer. Fermez tout autre onglet de connexion et réessayez.",
          )}
        </Alert>
      )}
      {/* Fallback for opaque links that do not advertise their redirect. */}
      {links.length > 0 && !onDesktop && !sent && !prompt.device && !code && (
        <details
          className="ob-login-helper"
          open={showRedirectHelp}
          onToggle={(e) => setShowRedirectHelp(e.currentTarget.open)}
        >
          <summary>
            {t(
              "New tab says “This site can’t be reached”?",
              "Le nouvel onglet affiche « Site inaccessible » ?",
            )}
          </summary>
          <div className="ob-login-helper-body">
            <p>
              {t(
                "That’s completely normal! On the final step, just copy the web address from the top bar of that tab and paste it below — we’ll finish the sign-in for you.",
                "C’est tout à fait normal ! À la dernière étape, copiez simplement l’adresse web en haut de cet onglet et collez-la ci-dessous : nous terminons la connexion pour vous.",
              )}
            </p>
            <form
              className="ob-login-inline-form"
              onSubmit={(e) => {
                e.preventDefault()
                void relay()
              }}
            >
              <TextField
                type="password"
                label={t(
                  "Address from the new tab",
                  "Adresse du nouvel onglet",
                )}
                placeholder="http://localhost:..."
                value={address}
                onChange={(e) => setAddress(e.currentTarget.value)}
              />
              <Button
                type="submit"
                variant="contained"
                disabled={sending || !address.trim()}
              >
                {t("Finish sign-in", "Terminer la connexion")}
              </Button>
            </form>
            {error && (
              <Alert severity="error">
                {t(
                  "That didn’t look like the final sign-in address. Copy the whole address starting with http://localhost and try again.",
                  "Cette adresse ne semble pas complète. Copiez toute l’adresse commençant par http://localhost puis réessayez.",
                )}
              </Alert>
            )}
          </div>
        </details>
      )}

      {/* Offscreen parser terminal — invisible to everyday users; only shown
          if someone deliberately asks for the technical view. */}
      {(hasInteractiveStep || slow || advanced) && (
        <div className="ob-login-tech-footer">
          <button
            type="button"
            className="ob-login-tech-toggle"
            aria-expanded={advanced}
            onClick={() => setAdvanced((prev) => !prev)}
          >
            {advanced
              ? t("Hide technical view", "Masquer la vue technique")
              : t("Technical view", "Vue technique")}
          </button>
          {onRestart && !sent && hasInteractiveStep && (
            <button
              type="button"
              className="ob-login-tech-toggle"
              onClick={onRestart}
            >
              {t("Restart sign-in", "Recommencer")}
            </button>
          )}
        </div>
      )}

      <div
        className={advanced ? "ob-login-tech-panel" : "ob-tty-parser"}
        aria-hidden={!advanced}
      >
        {advanced && (
          <div className="ob-login-tech-note">
            <CheckCircleIcon width={14} height={14} />
            <span>
              {t(
                "Troubleshooting view — you normally never need this.",
                "Vue de dépannage — normalement inutile au quotidien.",
              )}
            </span>
          </div>
        )}
        <div
          ref={host}
          className="ob-tty"
          style={advanced ? { height: 240, flex: "none" } : undefined}
        />
      </div>
    </div>
  )
}
