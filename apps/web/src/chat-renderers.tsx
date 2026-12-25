import {
  createContext,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react"
import type { ChatRenderer } from "../../../packages/plugin-kit/src/manifest"
import { api } from "./api"
import { connectRenderer, type RendererBundle } from "./chat-renderer-frame"
import { MarkdownCodeBlock, nodeText, type MarkdownPreProps } from "./code-copy"
import { useNearViewport } from "./MediaDownload"
import { subscribeEventSocket } from "./hooks"
import { FrameTheme } from "./plugin-theme"
import { usePluginsOptional } from "./plugin-ui"

type Choice = { key: string; plugin: string; url: string; spec: ChatRenderer }
type Grant = { key: string; bundle?: RendererBundle; error?: boolean }
type Registry = {
  choices: Map<string, Choice[]>
  grants: Map<string, Grant>
  choose(language: string, choice?: Choice): void
  fr: boolean
}
const RegistryContext = createContext<Registry | null>(null)
export const AssistantStreaming = createContext(false)

export function ChatRenderers({
  thread,
  fr,
  children,
}: {
  thread: string
  fr: boolean
  children: ReactNode
}) {
  const store = usePluginsOptional()
  const [grants, setGrants] = useState(new Map<string, Grant>())
  useLayoutEffect(() => {
    // A disable or replacement can be missed while the socket is down.
    const clear = () => setGrants((prev) => (prev.size ? new Map() : prev))
    const unsubscribe = subscribeEventSocket({ onClose: clear })
    window.addEventListener("pagehide", clear)
    return () => {
      unsubscribe()
      window.removeEventListener("pagehide", clear)
    }
  }, [])
  const choices = useMemo(() => {
    const result = new Map<string, Choice[]>()
    if (
      !thread ||
      !store?.identityKey ||
      store.status !== "ready" ||
      store.error
    )
      return result
    for (const p of store.plugins) {
      if (!p.enabled || p.packReleased || !p.frameRevision) continue
      for (const spec of p.manifest.chat?.renderers ?? []) {
        const key = JSON.stringify([
          store.identityKey,
          thread,
          p.id,
          p.pluginId,
          p.frameRevision,
          spec.id,
        ])
        const url = `/api/plugins/installed/${p.pluginId}/chat-renderers/${spec.id}?revision=${encodeURIComponent(p.frameRevision)}`
        for (const language of spec.languages) {
          const list = result.get(language) ?? []
          list.push({ key, plugin: p.pluginId, spec, url })
          result.set(language, list)
        }
      }
    }
    return result
  }, [thread, store?.identityKey, store?.status, store?.error, store?.plugins])
  useLayoutEffect(() => {
    setGrants((previous) => {
      if (!previous.size) return previous
      const kept = new Map(
        [...previous].filter(([lang, grant]) =>
          choices.get(lang)?.some((choice) => choice.key === grant.key),
        ),
      )
      return kept.size === previous.size ? previous : kept
    })
  }, [choices])
  const registry = useMemo<Registry>(
    () => ({
      choices,
      grants,
      fr,
      choose(language, choice) {
        if (!choice) {
          setGrants((prev) => {
            const next = new Map(prev)
            next.delete(language)
            return next
          })
          return
        }
        const grant = { key: choice.key }
        setGrants((prev) => new Map(prev).set(language, grant))
        function finish(result: Grant) {
          setGrants((prev) =>
            prev.get(language) === grant
              ? new Map(prev).set(language, result)
              : prev,
          )
        }
        void api<RendererBundle>(choice.url, { cache: "no-store" })
          .then((bundle) => {
            if (
              typeof bundle?.html !== "string" ||
              !bundle.html ||
              !Array.isArray(bundle.scripts) ||
              bundle.scripts.some((s) => typeof s !== "string")
            )
              throw Error("Missing renderer")
            finish({ ...grant, bundle })
          })
          .catch(() => finish({ ...grant, error: true }))
      },
    }),
    [choices, grants, fr],
  )
  return (
    <RegistryContext.Provider value={registry}>
      {children}
    </RegistryContext.Provider>
  )
}

export function AssistantCodeBlock(props: MarkdownPreProps) {
  const registry = useContext(RegistryContext)
  const classes = (
    props.node as { children?: { properties?: { className?: string[] } }[] }
  )?.children?.[0]?.properties?.className
  const language = classes
    ?.find((c) => c.startsWith("language-"))
    ?.slice(9)
    .toLowerCase()
  const choices = language && registry?.choices.get(language)
  const original = <MarkdownCodeBlock {...props} />
  if (!language || !registry || !choices) return original
  const source = nodeText(props.node).replace(/\n$/, "")
  if (source.length > 65536) return original
  const { grants, choose, fr } = registry
  const grant = grants.get(language)
  const active = choices.find((c) => c.key === grant?.key)
  return (
    <div className="ob-renderer">
      <div className="ob-renderer-bar" data-ob-ui-protected="true">
        {active ? (
          <>
            <strong>
              {language} · {active.plugin}
            </strong>
            <span>
              {grant?.error
                ? fr
                  ? "Indisponible"
                  : "Unavailable"
                : !grant?.bundle
                  ? fr
                    ? "Chargement…"
                    : "Loading…"
                  : null}
            </span>
            <button type="button" onClick={() => choose(language)}>
              {fr ? "Désactiver" : "Stop sharing"}
            </button>
          </>
        ) : (
          <>
            <span>
              {fr
                ? `Partager les blocs ${language} des réponses de cette conversation avec`
                : `Share assistant ${language} blocks in this chat with`}
            </span>
            {choices.map((c) => (
              <button
                key={c.key}
                type="button"
                onClick={(e) => {
                  if (e.isTrusted) choose(language, c)
                }}
              >
                {c.plugin}
                {c.spec.interactive
                  ? fr
                    ? " · interactif"
                    : " · interactive"
                  : ""}
              </button>
            ))}
          </>
        )}
      </div>
      {active && grant?.bundle ? (
        <Preview
          key={active.key}
          choice={active}
          bundle={grant.bundle}
          language={language}
          source={source}
          fr={fr}
        >
          {original}
        </Preview>
      ) : (
        original
      )}
    </div>
  )
}

function Preview({
  choice,
  bundle,
  language,
  source,
  fr,
  children,
}: {
  choice: Choice
  bundle: RendererBundle
  language: string
  source: string
  fr: boolean
  children: ReactNode
}) {
  const theme = useContext(FrameTheme)
  const streaming = useContext(AssistantStreaming)
  const [container, visible] = useNearViewport<HTMLDivElement>()
  const frame = useRef<HTMLIFrameElement>(null)
  const connection = useRef<ReturnType<typeof connectRenderer> | null>(null)
  const [height, setHeight] = useState(240)
  const [status, setStatus] = useState<"waiting" | "ready" | "failed">(
    "waiting",
  )
  const failed = status === "failed"
  useLayoutEffect(() => {
    if (!frame.current || !visible || failed) return
    try {
      connection.current = connectRenderer(
        frame.current,
        bundle,
        (h) => {
          if (h === undefined) setStatus("ready")
          else if (choice.spec.autoHeight !== false) setHeight(h)
        },
        () => setStatus("failed"),
      )
    } catch {
      setStatus("failed")
    }
    return () => {
      connection.current?.dispose()
      connection.current = null
    }
  }, [visible, bundle, failed, choice.spec.autoHeight])
  useLayoutEffect(() => {
    if (theme) connection.current?.sendTheme(theme)
  }, [theme, visible, bundle, choice.spec.autoHeight])
  useLayoutEffect(() => {
    connection.current?.send({ language, source, streaming })
  }, [language, source, streaming, visible, bundle])
  return (
    <div ref={container}>
      {visible && !failed && (
        <div className="ob-renderer-viewport">
          <iframe
            ref={frame}
            title={`${choice.plugin} · ${language}`}
            sandbox="allow-scripts"
            referrerPolicy="no-referrer"
            inert={!choice.spec.interactive}
            style={{
              width: "100%",
              border: 0,
              display: "block",
              height: status === "ready" ? height : 0,
            }}
          />
        </div>
      )}
      {failed && (
        <small>{fr ? "Aperçu indisponible" : "Preview unavailable"}</small>
      )}
      {status === "ready" ? (
        <details>
          <summary>{fr ? "Code source" : "Source"}</summary>
          {children}
        </details>
      ) : (
        children
      )}
    </div>
  )
}
