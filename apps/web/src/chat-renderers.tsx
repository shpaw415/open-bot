import Button from "@shpaw415/mui-lite/Button"
import {
  createContext,
  lazy,
  Suspense,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react"
import type { ChatRenderer } from "../../../packages/plugin-kit/src/manifest"
import { pluginPathOk } from "../../../packages/plugin-kit/src/shell"
import { api } from "./api"
import { connectRenderer, type RendererBundle } from "./chat-renderer-frame"
import { MarkdownCodeBlock, nodeText, type MarkdownPreProps } from "./code-copy"
import { AppTileIcon } from "./icons"
import { useNearViewport } from "./MediaDownload"
import { subscribeEventSocket } from "./hooks"
import {
  type EmbedCardHeight,
  usePluginEmbedsOptional,
} from "./plugin-embed-context"
import { EmbeddedPluginCard } from "./plugin-embeds"
import { ResourcePane } from "./plugin-resources"
import { type PluginTab, pluginTabs } from "./plugin-tabs"
import { FrameTheme } from "./plugin-theme"
import { usePluginsOptional } from "./plugin-ui"

const INLINE_DASHBOARD_MAX_CHARS = 2048
const INLINE_DASHBOARD_CAP = 3
const INLINE_PLUGIN_RE = /^[a-z0-9][a-z0-9-]{1,62}$/
const INLINE_TAB_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/
const INLINE_RESERVED_PARAMS = new Set([
  "lang",
  "obplugin",
  "obtab",
  "obaction",
  "obthread",
  "obtitle",
  "obpersona",
  "obtheme",
  "obshare",
  "obparams",
  "obembed",
  "obfolder",
  "obfolderid",
  "obproject",
  "obprojectid",
  "obprojectname",
  "obprojectslug",
  "obprojectinherited",
  "obsurface",
  "obslot",
  "obtoken",
  "tabcontextid",
])

function hasReservedInlineParams(path: string): boolean {
  const q = path.indexOf("?")
  if (q === -1) return false
  const params = new URLSearchParams(path.slice(q + 1).split("#", 1)[0] ?? "")
  for (const key of params.keys()) {
    if (INLINE_RESERVED_PARAMS.has(key.toLowerCase())) return true
  }
  return false
}

type InlineDashboardSpec = {
  plugin: string
  tab: string
  path?: string
  height: EmbedCardHeight
}

function parseInlineDashboardSpec(raw: string): InlineDashboardSpec | null {
  if (raw.length > INLINE_DASHBOARD_MAX_CHARS) return null
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null
    }
    const obj = parsed as Record<string, unknown>
    const plugin = typeof obj.plugin === "string" ? obj.plugin.trim() : ""
    const tab = typeof obj.tab === "string" ? obj.tab.trim() : ""
    if (!INLINE_PLUGIN_RE.test(plugin) || !INLINE_TAB_RE.test(tab)) return null
    let path: string | undefined
    if (obj.path !== undefined) {
      if (typeof obj.path !== "string") return null
      const trimmed = obj.path.trim()
      if (!pluginPathOk(trimmed) || trimmed.includes("#") || hasReservedInlineParams(trimmed)) {
        return null
      }
      path = trimmed
    }
    const height: EmbedCardHeight =
      obj.height === "compact" || obj.height === "tall" ? obj.height : "medium"
    return { plugin, tab, path, height }
  } catch {
    return null
  }
}

type InlineMount = { blockKey: string; tabKey: string }

type Choice = { key: string; plugin: string; url: string; spec: ChatRenderer }
type Grant = { key: string; bundle?: RendererBundle; error?: boolean }
type Registry = {
  account: string
  thread: string
  tabs: PluginTab[]
  choices: Map<string, Choice[]>
  grants: Map<string, Grant>
  choose(language: string, choice?: Choice): void
  inlineActive: ReadonlySet<string>
  openInline(blockKey: string, tabKey: string): void
  closeInline(blockKey: string): void
  fr: boolean
}
const RegistryContext = createContext<Registry | null>(null)
export const AssistantStreaming = createContext(false)
export const MarkdownBlockContext = createContext<{
  text: string
  messageId: string
  segmentIndex: number
}>({ text: "", messageId: "", segmentIndex: 0 })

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
  const [inlineMounts, setInlineMounts] = useState<InlineMount[]>([])
  useLayoutEffect(() => {
    setInlineMounts((prev) => (prev.length ? [] : prev))
  }, [thread])
  useLayoutEffect(() => {
    // A disable or replacement can be missed while the socket is down.
    const clear = () => {
      setGrants((prev) => (prev.size ? new Map() : prev))
      setInlineMounts((prev) => (prev.length ? [] : prev))
    }
    const unsubscribe = subscribeEventSocket({ onClose: clear })
    window.addEventListener("pagehide", clear)
    return () => {
      unsubscribe()
      window.removeEventListener("pagehide", clear)
    }
  }, [])
  const liveTabs = useMemo(
    () =>
      store?.status === "ready" && !store.error
        ? pluginTabs(store.plugins)
        : [],
    [store?.status, store?.error, store?.plugins],
  )
  useLayoutEffect(() => {
    setInlineMounts((prev) => {
      if (!prev.length) return prev
      const validKeys = new Set(liveTabs.map((t) => t.key))
      const kept = prev.filter((item) => validKeys.has(item.tabKey))
      return kept.length === prev.length ? prev : kept
    })
  }, [liveTabs])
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
  const inlineActive = useMemo(
    () => new Set(inlineMounts.map((m) => m.blockKey)),
    [inlineMounts],
  )
  const registry = useMemo<Registry>(
    () => ({
      account: store?.identityKey ?? "",
      thread,
      tabs: liveTabs,
      choices,
      grants,
      fr,
      inlineActive,
      openInline(blockKey, tabKey) {
        setInlineMounts((prev) => {
          if (prev.some((m) => m.blockKey === blockKey)) return prev
          const next = [...prev, { blockKey, tabKey }]
          while (next.length > INLINE_DASHBOARD_CAP) next.shift()
          return next
        })
      },
      closeInline(blockKey) {
        setInlineMounts((prev) => prev.filter((m) => m.blockKey !== blockKey))
      },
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
    [store?.identityKey, thread, liveTabs, choices, grants, fr, inlineActive],
  )
  return (
    <RegistryContext.Provider value={registry}>
      {children}
    </RegistryContext.Provider>
  )
}

function ChatInlineDashboardCard({
  spec,
  blockKey,
  registry,
}: {
  spec: InlineDashboardSpec
  blockKey: string
  registry: Registry
}) {
  const streaming = useContext(AssistantStreaming)
  const embeds = usePluginEmbedsOptional()
  const fromPane = useContext(ResourcePane)
  const { fr } = registry
  const tabKey = `${spec.plugin}:${spec.tab}`
  const liveTab = registry.tabs.find((t) => t.key === tabKey)
  const safePath = liveTab?.kind === "app" ? spec.path : undefined
  const mounted = Boolean(liveTab && registry.inlineActive.has(blockKey))

  if (!liveTab) {
    return (
      <div className="ob-chat-inline-card" data-ob-ui-protected="true">
        <div className="ob-chat-inline-head">
          <div className="ob-chat-inline-info">
            <strong>{tabKey}</strong>
            <small style={{ color: "var(--ob-muted)" }}>
              {fr
                ? "Extension non installée ou désactivée"
                : "Plugin not installed or disabled"}
            </small>
          </div>
        </div>
      </div>
    )
  }

  if (mounted) {
    return (
      <div style={{ margin: "8px 0" }}>
        <EmbeddedPluginCard
          tab={liveTab}
          account={registry.account}
          slot="chat-inline"
          entryId={blockKey}
          pathOverride={safePath}
          size="full"
          height={spec.height}
          onOpenModal={
            embeds?.openModal
              ? () => embeds.openModal({ tabKey: liveTab.key, path: safePath })
              : undefined
          }
          onOpenSplit={
            embeds?.openInSplit
              ? () => embeds.openInSplit(liveTab.key, safePath, fromPane)
              : undefined
          }
          onOpenFull={
            embeds?.openFullApp
              ? () => embeds.openFullApp(liveTab.key, safePath)
              : undefined
          }
          onRemove={() => registry.closeInline(blockKey)}
          fr={fr}
        />
      </div>
    )
  }

  return (
    <div className="ob-chat-inline-card" data-ob-ui-protected="true">
      <div className="ob-chat-inline-head">
        <div className="ob-chat-inline-info">
          <AppTileIcon icon={liveTab.icon} name={liveTab.title} size={20} />
          <div className="ob-embed-card-titles">
            <strong>{liveTab.title}</strong>
            <small>
              {liveTab.pluginName || liveTab.pluginId} · {liveTab.pluginId}
            </small>
          </div>
        </div>
        <div className="ob-chat-inline-actions">
          <Button
            size="small"
            variant="contained"
            disabled={streaming}
            onClick={(e) => {
              if (!e.isTrusted || streaming) return
              registry.openInline(blockKey, liveTab.key)
            }}
          >
            {fr ? "Charger ici" : "Load inline"}
          </Button>
          {embeds?.openModal && (
            <Button
              size="small"
              variant="outlined"
              disabled={streaming}
              onClick={(e) => {
                if (!e.isTrusted || streaming) return
                embeds.openModal({ tabKey: liveTab.key, path: safePath })
              }}
            >
              {fr ? "Ouvrir en modale" : "Open in modal"}
            </Button>
          )}
        </div>
      </div>
      {safePath && <code className="ob-chat-inline-path">{safePath}</code>}
    </div>
  )
}

const OpenUIBlock = lazy(() =>
  import("./OpenUIBlock").catch(() => ({
    default: ({ children }: { children: ReactNode }) => <>{children}</>,
  })),
)

// Markdown also produces a <pre> for an unfinished fence at the end of a
// stopped reply. Only offer a local preview after the matching closing line.
function closedFence(markdown: string) {
  const open = /^(`{3,}|~{3,})/.exec(markdown)?.[1]
  const close = /[\r\n][ \t>]*(`{3,}|~{3,})[ \t]*$/.exec(markdown)?.[1]
  return open && close?.startsWith(open)
}

export function AssistantCodeBlock(props: MarkdownPreProps) {
  const registry = useContext(RegistryContext)
  const blockMeta = useContext(MarkdownBlockContext)
  const streaming = useContext(AssistantStreaming)
  const node = props.node as
    | {
        position?: { start?: { offset?: number }; end?: { offset?: number } }
        children?: { properties?: { className?: string[] } }[]
      }
    | undefined
  const classes = node?.children?.[0]?.properties?.className
  const start = node?.position?.start?.offset
  const end = node?.position?.end?.offset
  const language = classes
    ?.find((c) => c.startsWith("language-"))
    ?.slice(9)
    .toLowerCase()
  const original = <MarkdownCodeBlock {...props} />
  if (!language || !registry) return original
  if (language === "plugin-dashboard") {
    const raw = nodeText(props.node).replace(/\n$/, "")
    const spec = parseInlineDashboardSpec(raw)
    if (!spec) return original
    const offset = start ?? 0
    const blockKey = `${blockMeta.messageId}:${blockMeta.segmentIndex}:${offset}:${spec.plugin}:${spec.tab}`
    return (
      <ChatInlineDashboardCard
        spec={spec}
        blockKey={blockKey}
        registry={registry}
      />
    )
  }
  const choices = registry.choices.get(language)
  const openui = language === "openui" || language === "openui-lang"
  if (!choices && !openui) return original
  const source = nodeText(props.node).replace(/\n$/, "")
  if (source.length > 65536) return original
  const { grants, choose, fr } = registry
  const grant = grants.get(language)
  const active = choices?.find((c) => c.key === grant?.key)
  let local = original
  if (
    openui &&
    !active &&
    !streaming &&
    source.length <= 16_384 &&
    start !== undefined &&
    end !== undefined &&
    closedFence(blockMeta.text.slice(start, end))
  ) {
    const key = JSON.stringify([
      registry.account,
      registry.thread,
      blockMeta.messageId,
      blockMeta.segmentIndex,
      start,
      source,
    ])
    local = (
      <Suspense fallback={original}>
        <OpenUIBlock key={key} source={source} fr={fr}>
          {original}
        </OpenUIBlock>
      </Suspense>
    )
  }
  if (!choices) return local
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
        local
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
