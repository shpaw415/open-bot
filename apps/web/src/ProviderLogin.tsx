import Alert from "@shpaw415/mui-lite/Alert"
import Button from "@shpaw415/mui-lite/Button"
import TextField from "@shpaw415/mui-lite/TextField"
import type { Terminal } from "@xterm/xterm"
import { useEffect, useRef, useState } from "react"
import { api } from "./api"
import "./provider-form.css"
import { VaultOverrideCheckbox } from "./vault-lock"
import "@xterm/xterm/css/xterm.css"

export function loginPrompt(screen: string) {
  const text = screen.replace(/https?:\/\/\S+/g, "")
  const device = /\bcode\b/i.test(text)
    ? text.match(/(?:^|\s)([A-Z0-9]{4,6}-[A-Z0-9]{4,6})(?=\s|$)/)?.[1]
    : undefined
  const last = text.trim().split("\n").slice(-2).join(" ")
  return {
    device,
    key: /(?:enter|paste|provide).*api[ -]?key|api key\s*[:…]$/i.test(last),
    code: /(?:paste|enter).*code.*here|(?:paste|enter) (?:the )?(?:authorization |authentication |verification )?code\s*[:…]/i.test(
      last,
    ),
  }
}

type LoginProps = {
  id: string
  provider: string
  fr: boolean
  onExit: (success: boolean) => void
}

export function ProviderLogin(props: LoginProps) {
  return <LoginSession key={`${props.id}:${props.provider}`} {...props} />
}

function LoginSession({ id, provider, fr, onExit }: LoginProps) {
  const host = useRef<HTMLDivElement>(null)
  const socket = useRef<WebSocket | null>(null)
  const exit = useRef(onExit)
  exit.current = onExit
  const [links, setLinks] = useState<string[]>([])
  const [prompt, setPrompt] = useState<ReturnType<typeof loginPrompt>>({
    key: false,
    code: false,
    device: undefined,
  })
  const [value, setValue] = useState("")
  const [address, setAddress] = useState("")
  const [error, setError] = useState(false)
  const [sending, setSending] = useState(false)
  const [sent, setSent] = useState(false)
  const [slow, setSlow] = useState(false)
  const [advanced, setAdvanced] = useState(false)
  const [vault, setVault] = useState<"loading" | "error" | boolean>("loading")
  const [override, setOverride] = useState(false)
  const keyPrompt = useRef(false)
  const allowKey = useRef(false)
  const locked = prompt.key && vault !== false && !override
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
    const timer = setTimeout(() => setSlow(true), 7000)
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
        if (element.clientWidth && element.clientHeight) fit.fit()
      })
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
            if (frame.op === "urls" && Array.isArray(frame.urls))
              setLinks(
                frame.urls
                  .filter(
                    (link: unknown) =>
                      typeof link === "string" &&
                      URL.canParse(link) &&
                      new URL(link).protocol === "https:",
                  )
                  .slice(-3)
                  .reverse(),
              )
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
          setPrompt(next)
        })
      }
    }
    void open(node).catch(() => end(false))
    return () => {
      stopped = true
      clearTimeout(timer)
      observer?.disconnect()
      socket.current?.close()
      term?.dispose()
    }
  }, [id])
  const code =
    (provider === "antigravity" && links.length > 0) ||
    (prompt.code && !prompt.device)
  const input = prompt.key || code
  const t = (en: string, french: string) => (fr ? french : en)
  async function relay() {
    setSending(true)
    setError(false)
    try {
      const result = await api<{ status: number; delivered: boolean }>(
        `/api/providers/login/${encodeURIComponent(id)}/callback`,
        { method: "POST", body: JSON.stringify({ url: address.trim() }) },
      )
      if (!result.delivered || result.status >= 400) setError(true)
      else {
        setSent(true)
        setAddress("")
      }
    } catch {
      setError(true)
    } finally {
      setSending(false)
    }
  }
  return (
    <div className="ob-provider-form">
      <output>
        {sent
          ? t("Checking your sign-in…", "Vérification en cours…")
          : links.length
            ? t(
                "Sign in in the new tab, then return here.",
                "Connectez-vous dans le nouvel onglet, puis revenez ici.",
              )
            : input
              ? null
              : slow
                ? t(
                    "Still waiting? Check the instructions below.",
                    "Toujours en attente ? Consultez les instructions ci-dessous.",
                  )
                : t("Preparing sign-in…", "Préparation de la connexion…")}
      </output>
      {prompt.device && !sent && (
        <div>
          {t(
            "Enter this code on the sign-in page:",
            "Entrez ce code sur la page de connexion :",
          )}{" "}
          <strong style={{ userSelect: "all" }}>{prompt.device}</strong>
        </div>
      )}
      {!sent &&
        links.map((link, i) => (
          <Button
            key={link}
            variant={i ? "text" : "contained"}
            onClick={() => window.open(link, "_blank", "noopener,noreferrer")}
          >
            {t("Open", "Ouvrir")} {new URL(link).hostname}
          </Button>
        ))}
      {prompt.key && vault === "error" && (
        <Button onClick={() => setVault("loading")}>
          {t("Retry vault check", "Revérifier le coffre")}
        </Button>
      )}
      {input && !sent && !advanced && (
          <TextField
            type="password"
            disabled={locked}
            placeholder={locked && vault === true ? t("Using the vault key", "Clé du coffre utilisée") : undefined}
            label={prompt.key ? t("API key", "Clé API") : t("Code from the sign-in page", "Code de la page de connexion")}
            value={value}
            onChange={(e) => setValue(e.currentTarget.value)}
          />
      )}
      {prompt.key && vault === true && !sent && (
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
      {input && !sent && !advanced && (
          <Button
            variant="contained"
            disabled={locked || !value.trim() || /\p{Cc}/u.test(value)}
            onClick={() => {
              if (keyPrompt.current && !allowKey.current) return
              const ws = socket.current
              if (ws?.readyState !== 1) return
              ws.send(new TextEncoder().encode(`${value.trim()}\r`))
              setValue("")
              setSent(true)
            }}
          >
            {t("Verify", "Vérifier")}
          </Button>
      )}
      {links.length > 0 && !sent && (
        <details>
          <summary>
            {t(
              "Browser can’t open the final page?",
              "La dernière page ne s’ouvre pas ?",
            )}
          </summary>
          <p>
            {t(
              "If the address starts with http://localhost or http://127.0.0.1, copy the entire address from that tab and paste it here.",
              "Si l’adresse commence par http://localhost ou http://127.0.0.1, copiez l’adresse complète de cet onglet et collez-la ici.",
            )}
          </p>
          <TextField
            type="password"
            label={t("Final page address", "Adresse de la dernière page")}
            value={address}
            onChange={(e) => setAddress(e.currentTarget.value)}
          />
          <Button
            disabled={sending || !address.trim()}
            onClick={() => void relay()}
          >
            {t("Finish sign-in", "Terminer la connexion")}
          </Button>
          {error && (
            <Alert severity="error">
              {t(
                "Check the full address or restart sign-in.",
                "Vérifiez l’adresse complète ou recommencez.",
              )}
            </Alert>
          )}
        </details>
      )}
      <details
        open={advanced}
        onToggle={(e) => setAdvanced(e.currentTarget.open)}
      >
        <summary>
          {t(
            "More instructions and manual sign-in",
            "Instructions et connexion manuelle",
          )}
        </summary>
        <div
          ref={host}
          className="ob-tty"
          style={{ height: 280, flex: "none" }}
        />
      </details>
    </div>
  )
}
