import { useDashboardText, useDashboardTextRef } from "../dashboard-language"
import { FileActions } from "../plugin-resources"
import { SelectedDestination } from "../dashboard-arrival"
import Box from "@shpaw415/mui-lite/Box"
import { CircularProgress } from "@shpaw415/mui-lite/Progress"
import Typography from "@shpaw415/mui-lite/Typography"
import type * as Monaco from "monaco-editor"
import {
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { api, ensureDesktopReady } from "../api"
import { searchParam, useBackLayer, usePaneNav } from "../back-nav"
import { useDirtyFlag } from "../dirty-form"
import { confirmDiscard } from "../discard-guard"
import { type EventStream, useMobile } from "../hooks"
import {
  ArrowBackIcon,
  ChatIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CloseIcon,
  DeleteIcon,
  DescriptionIcon,
  FolderIcon,
  FolderOpenIcon,
  PushPinIcon,
  RefreshIcon,
  SaveIcon,
  SearchIcon,
  TerminalIcon,
} from "../icons"
import Editor from "../MonacoEditor"
import { PARAM_FILE } from "../routes"
import { useThemeMode } from "../theme"
import { useToolPalette } from "../use-tool-palette"
import {
  baseName,
  decodeContent,
  dirName,
  type FileContent,
  type FileIconToken,
  fuzzyFilterFiles,
  iconForFile,
  languageFor,
  parseEntries,
  pathSegments,
  relPath,
  type TreeEntry,
} from "./file-utils"
import { useProjectChanges } from "./project-changes"
import { ProjectTerminal } from "./ProjectTerminal"
import {
  iconColors,
  monoFont,
  uiFont,
  useVscode,
  VscodeContext,
  vscodeTheme,
} from "./theme"
import type { ProjectInfo } from "./types"

// Monaco's TypeScript worker resolves bare specifiers (node:os, process, Bun,
// react) through extra libs served from /monaco/types by scripts/ide-types.ts.
// The worker has no directoryExists, so paths mappings (fileExists only) do the
// node_modules-style lookup. 100 = TS 5.x ModuleResolutionKind.Bundler.
const MODULE_RESOLUTION_BUNDLER = 100
// Unresolvable bare specifiers (project deps not shipped in /monaco/types) are
// noise in a lightweight browser editor, so "cannot find module" is ignored.
const TS_DIAGNOSTIC_CODES_TO_IGNORE = [2307, 7016]

type TypeScriptModule = (typeof Monaco)["typescript"]

let typeAssetsPromise: Promise<void> | null = null

const TS_COMPILER_PATHS: Record<string, string[]> = {
  "@open-bot/plugin-react": ["/node_modules/@open-bot/plugin-react/index.d.ts"],
  "@open-bot/plugin-ui": ["/node_modules/@open-bot/plugin-ui/index.d.ts"],
  "@open-bot/plugin-kit/sdk": ["/node_modules/@open-bot/plugin-kit/sdk.d.ts"],
  "react-dom/client": ["/node_modules/@types/react-dom/client.d.ts"],
  react: ["/node_modules/@types/react/index.d.ts"],
  "react/jsx-runtime": ["/node_modules/@types/react/jsx-runtime.d.ts"],
  "react/jsx-dev-runtime": ["/node_modules/@types/react/jsx-dev-runtime.d.ts"],
  "*": [
    "/node_modules/@types/node/*.d.ts",
    "/node_modules/@types/react/*.d.ts",
    "/node_modules/bun-types/*.d.ts",
  ],
}

type TypeManifest = {
  hash: string
  packages: { dir: string; files: string[] }[]
}

async function loadTypeAssets(ts: TypeScriptModule): Promise<void> {
  try {
    const res = await fetch("/monaco/types/manifest.json")
    if (!res.ok) return
    const manifest: TypeManifest = await res.json()
    await Promise.all(
      manifest.packages.flatMap((pkg) =>
        pkg.files.map(async (file) => {
          const fileRes = await fetch(`/monaco/types/${pkg.dir}/${file}`)
          if (!fileRes.ok) return
          const content = await fileRes.text()
          const libPath = `/node_modules/${pkg.dir}/${file}`
          ts.typescriptDefaults.addExtraLib(content, libPath)
          ts.javascriptDefaults.addExtraLib(content, libPath)
        }),
      ),
    )
  } catch {
    // Type assets are best-effort; the editor still works without them.
  }
}

function applyTsDefaults(): void {
  const amdRequire = (
    window as unknown as {
      require?: (modules: string[], cb: (mod: TypeScriptModule) => void) => void
    }
  ).require
  if (!amdRequire) return
  amdRequire(["vs/language/typescript/monaco.contribution"], (ts) => {
    const compilerOptions = {
      target: ts.ScriptTarget.ESNext,
      module: ts.ModuleKind.ESNext,
      moduleResolution: MODULE_RESOLUTION_BUNDLER,
      allowNonTsExtensions: true,
      allowImportingTsExtensions: true,
      esModuleInterop: true,
      jsx: ts.JsxEmit.ReactJSX,
      skipLibCheck: true,
      noEmit: true,
      baseUrl: "/",
      paths: TS_COMPILER_PATHS,
    } as unknown as Monaco.typescript.CompilerOptions
    const diagnostics: Monaco.typescript.DiagnosticsOptions = {
      noSemanticValidation: false,
      noSyntaxValidation: false,
      diagnosticCodesToIgnore: TS_DIAGNOSTIC_CODES_TO_IGNORE,
    }
    ts.typescriptDefaults.setCompilerOptions(compilerOptions)
    ts.typescriptDefaults.setDiagnosticsOptions(diagnostics)
    ts.javascriptDefaults.setCompilerOptions({
      ...compilerOptions,
      allowJs: true,
      checkJs: false,
    })
    ts.javascriptDefaults.setDiagnosticsOptions(diagnostics)
    if (!typeAssetsPromise) {
      typeAssetsPromise = loadTypeAssets(ts)
    }
  })
}

type Toast = { text: string; error?: boolean }

function FileGlyph({
  token,
  size = 16,
}: {
  token: FileIconToken
  size?: number
}) {
  const color = iconColors[token] ?? iconColors.file
  if (token === "react") {
    return (
      <svg viewBox="0 0 24 24" width={size} height={size} aria-hidden="true">
        <circle cx="12" cy="12" r="2" fill={color} />
        <g stroke={color} strokeWidth="1" fill="none">
          <ellipse cx="12" cy="12" rx="9" ry="3.6" />
          <ellipse
            cx="12"
            cy="12"
            rx="9"
            ry="3.6"
            transform="rotate(60 12 12)"
          />
          <ellipse
            cx="12"
            cy="12"
            rx="9"
            ry="3.6"
            transform="rotate(120 12 12)"
          />
        </g>
      </svg>
    )
  }
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} aria-hidden="true">
      <path
        fill={color}
        d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8l-6-6zm4 18H6V4h7v5h5v11z"
      />
      <text
        x="12"
        y="17.5"
        textAnchor="middle"
        fontSize="7.5"
        fontFamily={monoFont}
        fontWeight="700"
        fill={color}
      >
        {token === "ts"
          ? "TS"
          : token === "js"
            ? "JS"
            : token === "json"
              ? "{}"
              : ""}
      </text>
    </svg>
  )
}

function FolderGlyph({ open, size = 16 }: { open: boolean; size?: number }) {
  return open ? (
    <FolderOpenIcon
      width={size}
      height={size}
      style={{ color: iconColors.folder }}
    />
  ) : (
    <FolderIcon
      width={size}
      height={size}
      style={{ color: iconColors.folder }}
    />
  )
}

function Chevron({ open }: { open: boolean }) {
  const vscode = useVscode()
  return (
    <ChevronRightIcon
      width={16}
      height={16}
      style={{
        color: vscode.sidebarFg,
        transform: open ? "rotate(90deg)" : "none",
        transition: "transform 0.1s ease",
        flexShrink: 0,
      }}
    />
  )
}

const EDITOR_OPTIONS: Monaco.editor.IStandaloneEditorConstructionOptions = {
  fontFamily: monoFont,
  fontSize: 14,
  fontLigatures: true,
  minimap: { enabled: true, renderCharacters: false, maxColumn: 120 },
  smoothScrolling: true,
  cursorBlinking: "smooth",
  cursorSmoothCaretAnimation: "on",
  renderLineHighlight: "all",
  renderWhitespace: "selection",
  bracketPairColorization: { enabled: true },
  guides: { bracketPairs: true },
  scrollbar: {
    verticalScrollbarSize: 14,
    horizontalScrollbarSize: 12,
    useShadows: false,
  },
  overviewRulerBorder: false,
  automaticLayout: true,
  scrollBeyondLastLine: true,
  padding: { top: 8 },
}

function without<T>(map: Record<string, T>, path: string) {
  if (!Object.hasOwn(map, path)) return map
  const next = { ...map }
  delete next[path]
  return next
}

type PanelTab = "terminal" | "thread"

export function Ide({
  project,
  onBack,
  subscribe,
  threadBar,
  onThreadDock,
}: {
  project: ProjectInfo
  onBack: () => void
  subscribe?: EventStream["subscribe"]
  threadBar?: ReactNode
  onThreadDock?: (el: HTMLDivElement | null) => void
}) {
  const liveText = useDashboardTextRef()
  const { tr } = useDashboardText()
  const mobile = useMobile()
  const paneNav = usePaneNav()
  const { pushSearch } = paneNav
  const { mode } = useThemeMode()
  const editorColors = useToolPalette("editor")
  const vscode = useMemo(
    () => vscodeTheme(mode, editorColors),
    [mode, editorColors],
  )
  const [root, setRoot] = useState<TreeEntry[] | null>(null)
  const [treeError, setTreeError] = useState("")
  const [quickError, setQuickError] = useState("")
  const [children, setChildren] = useState<Record<string, TreeEntry[]>>({})
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const [tabs, setTabs] = useState<string[]>([])
  const [pinned, setPinned] = useState<string[]>([])
  const [hoverTab, setHoverTab] = useState<string | null>(null)
  const [active, setActive] = useState<string | null>(null)
  const [saved, setSaved] = useState<Record<string, string>>({})
  const [draft, setDraft] = useState<Record<string, string>>({})
  const [previews, setPreviews] = useState<Record<string, FileContent>>({})
  const [loading, setLoading] = useState<Record<string, boolean>>({})
  const loadingFile = active && loading[active]
  const [saving, setSaving] = useState(false)
  const [toast, setToast] = useState<Toast | null>(null)
  const [quickOpen, setQuickOpen] = useState(false)
  const [quickQuery, setQuickQuery] = useState("")
  const [quickIndex, setQuickIndex] = useState(0)
  const [quickFiles, setQuickFiles] = useState<string[] | null>(null)
  const [sidebar, setSidebar] = useState(!mobile)
  const [cursor, setCursor] = useState({ ln: 1, col: 1 })
  const [panelOpen, setPanelOpen] = useState(false)
  const [panelTab, setPanelTab] = useState<PanelTab>("terminal")
  const [panelHeight, setPanelHeight] = useState(280)
  const [termStarted, setTermStarted] = useState(false)

  const stateRef = useRef({ active, draft, saved, project, saving })
  stateRef.current = { active, draft, saved, project, saving }
  const quickInputRef = useRef<HTMLInputElement | null>(null)
  const editorRef = useRef<Monaco.editor.IStandaloneCodeEditor | null>(null)
  const editorColRef = useRef<HTMLDivElement>(null)
  const dockRef = useRef<HTMLDivElement>(null)
  const previousFile = useRef("")
  const stale = useRef(new Set<string>())
  const models = useRef(new Map<string, Monaco.editor.ITextModel>())
  const reads = useRef(new Map<string, AbortController>())
  const savingPath = useRef<string | null>(null)
  const showPanelRef = useRef<(tab: PanelTab) => void>(() => {})

  const showToast = useCallback((text: string, error = false) => {
    setToast({ text, error })
    window.setTimeout(() => {
      setToast((current) => (current?.text === text ? null : current))
    }, 4200)
  }, [])

  const showPanel = useCallback(
    (tab: PanelTab) => {
      if (tab === "terminal") setTermStarted(true)
      if (panelOpen && panelTab === tab) {
        setPanelOpen(false)
        return
      }
      setPanelTab(tab)
      setPanelOpen(true)
      if (tab === "thread") setPanelHeight((height) => Math.max(height, 360))
    },
    [panelOpen, panelTab],
  )
  showPanelRef.current = showPanel

  const selectPanelTab = useCallback((tab: PanelTab) => {
    if (tab === "terminal") setTermStarted(true)
    setPanelTab(tab)
    if (tab === "thread") setPanelHeight((height) => Math.max(height, 360))
  }, [])

  useEffect(() => {
    if (!onThreadDock) return
    if (!(panelOpen && panelTab === "thread")) {
      onThreadDock(null)
      return
    }
    onThreadDock(dockRef.current)
    return () => onThreadDock(null)
  }, [onThreadDock, panelOpen, panelTab])

  const listDir = useCallback(
    async (dir: string, signal?: AbortSignal): Promise<TreeEntry[]> => {
      const body = await api<unknown>(
        `/api/projects/${project.id}/files?path=${encodeURIComponent(dir)}`,
        { signal },
      )
      return parseEntries(body, dir).filter(
        (entry) => !(entry.name === ".git" && entry.isDir),
      )
    },
    [project.id],
  )

  const refreshTree = useCallback(async () => {
    setTreeError("")
    try {
      const entries = await listDir(project.path)
      setRoot(entries)
    } catch (error) {
      setTreeError(
        error instanceof Error ? error.message : liveText.current.tr("could not list the project"),
      )
    }
  }, [liveText, listDir, project.path])

  const dirty = useMemo(() => {
    const out: Record<string, boolean> = {}
    for (const path of Object.keys(draft)) {
      out[path] = draft[path] !== saved[path]
    }
    return out
  }, [draft, saved])
  const dirtyRef = useRef(dirty)
  dirtyRef.current = dirty
  const hasDirty = useMemo(() => Object.values(dirty).some(Boolean), [dirty])
  // Every modified file joins the shell's global guard: leaving through the
  // sidebar, the browser Back button, or a tab close all warn the same way
  // as closeTab does. Unmount clears it automatically.
  useDirtyFlag(hasDirty)
  const pinnedRef = useRef(pinned)
  pinnedRef.current = pinned
  const orderedTabs = useMemo(() => {
    const open = new Set(tabs)
    const pins = pinned.filter((path) => open.has(path))
    const pinSet = new Set(pins)
    return [...pins, ...tabs.filter((path) => !pinSet.has(path))]
  }, [pinned, tabs])

  const cancelRead = useCallback((path: string) => {
    reads.current.get(path)?.abort()
    reads.current.delete(path)
  }, [])

  const releaseFile = useCallback(
    (path: string) => {
      cancelRead(path)
      setSaved((current) => without(current, path))
      setDraft((current) => without(current, path))
      setPreviews((current) => without(current, path))
      setLoading((current) => without(current, path))
    },
    [cancelRead],
  )

  // Monaco keeps detached models (including their undo stacks) by URI.
  // Release the ones owned by closed or invalidated tabs after a switch.
  useEffect(() => {
    for (const [path, model] of models.current) {
      if (model.isDisposed()) models.current.delete(path)
      else if (saved[path] === undefined && !model.isAttachedToEditor()) {
        models.current.delete(path)
        model.dispose()
      }
    }
  }, [saved])
  useEffect(() => {
    const owned = models.current
    const pending = reads.current
    return () => {
      for (const read of pending.values()) read.abort()
      pending.clear()
      previousFile.current = ""
      for (const model of owned.values()) {
        if (!model.isDisposed() && !model.isAttachedToEditor()) model.dispose()
      }
      owned.clear()
      savingPath.current = null
    }
  }, [])

  // Only the current read may install a file. A keystroke or close cancels
  // it synchronously, even before React commits the new dirty state.
  const readFile = useCallback(
    async (path: string, refresh = false) => {
      stale.current.delete(path)
      cancelRead(path)
      const read = new AbortController()
      reads.current.set(path, read)
      if (!refresh) setLoading((current) => ({ ...current, [path]: true }))
      try {
        const body = await api<unknown>(
          `/api/projects/${project.id}/file?path=${encodeURIComponent(path)}`,
          { signal: read.signal },
        )
        if (read.signal.aborted || dirtyRef.current[path]) return
        const content = decodeContent(baseName(path), body)
        if (content?.kind === "text") {
          const editor =
            stateRef.current.active === path && refresh
              ? editorRef.current
              : null
          const view = editor?.saveViewState()
          setSaved((current) => ({ ...current, [path]: content.text }))
          setDraft((current) => ({ ...current, [path]: content.text }))
          setPreviews((current) => without(current, path))
          if (editor && view) {
            requestAnimationFrame(() => {
              if (
                editorRef.current === editor &&
                stateRef.current.active === path &&
                !dirtyRef.current[path]
              )
                editor.restoreViewState(view)
            })
          }
        } else if (content) {
          setSaved((current) => without(current, path))
          setDraft((current) => without(current, path))
          setPreviews((current) => ({ ...current, [path]: content }))
        }
      } catch (error) {
        // A background read can fail when the file was just removed.
        if (!read.signal.aborted && !refresh)
          showToast(
            error instanceof Error ? error.message : liveText.current.tr("could not open the file"),
            true,
          )
      } finally {
        if (reads.current.get(path) === read) {
          reads.current.delete(path)
          setLoading((current) => without(current, path))
        }
      }
    },
    [liveText, cancelRead, project.id, showToast],
  )

  useEffect(() => {
    if (active && stale.current.has(active)) void readFile(active)
  }, [active, readFile])

  useProjectChanges(project.path, subscribe, async (files, signal) => {
    let currentRead: Promise<void> | undefined
    for (const path of tabs) {
      if (files && !files.has(path)) continue
      if (dirtyRef.current[path]) {
        showToast(
          liveText.current.tr("{0} changed on the desktop — your edits are unsaved", baseName(path)),
        )
      } else if (path === active) {
        currentRead = readFile(path, true)
      } else if (!stale.current.has(path)) {
        // Refresh a background tab on selection, never download every open file.
        stale.current.add(path)
        releaseFile(path)
      }
    }
    // A directory we never opened has no cached tree to update.
    const paths = files && [...files]
    const dirs = [
      project.path,
      ...Object.keys(children).filter(
        (dir) => !paths || paths.some((file) => file.startsWith(`${dir}/`)),
      ),
    ]
    for (const dir of dirs) {
      if (signal.aborted) return
      try {
        const entries = await listDir(dir, signal)
        if (signal.aborted) return
        if (dir === project.path) setRoot(entries)
        else setChildren((current) => ({ ...current, [dir]: entries }))
      } catch {
        // Leave the last good tree intact until the next batch.
      }
    }
    await currentRead
  })

  useEffect(() => {
    void refreshTree()
  }, [refreshTree])

  const openFile = useCallback(
    (path: string) => {
      setActive(path)
      setTabs((current) =>
        current.includes(path) ? current : [...current, path],
      )
      if (
        saved[path] !== undefined ||
        previews[path] !== undefined ||
        reads.current.has(path)
      )
        return
      return readFile(path)
    },
    [previews, readFile, saved],
  )

  // The active file rides ?file= (replace — tab switches do not stack
  // history; Back still leaves the project in one step, and a reload or
  // shared link reopens the same file).
  const requestedFile = searchParam(paneNav.search, PARAM_FILE)
  useEffect(() => {
    // A reviewed navigation can select another file in this already mounted
    // project. Do not let the previous tab overwrite the new history entry.
    if (previousFile.current !== requestedFile) {
      previousFile.current = requestedFile
      if (requestedFile && requestedFile !== active) {
        void openFile(requestedFile)
        return
      }
    }
    if (requestedFile !== (active ?? ""))
      pushSearch({ [PARAM_FILE]: active }, { replace: true })
  }, [requestedFile, active, openFile, pushSearch])

  const toggleDir = useCallback(
    (dir: string) => {
      const isOpen = expanded[dir]
      setExpanded((current) => ({ ...current, [dir]: !isOpen }))
      if (isOpen || children[dir]) return
      void listDir(dir)
        .then((entries) =>
          setChildren((current) => ({ ...current, [dir]: entries })),
        )
        .catch(() => {
          setExpanded((current) => ({ ...current, [dir]: false }))
          showToast(liveText.current.tr("could not open the folder"), true)
        })
    },
    [liveText, children, expanded, listDir, showToast],
  )

  const saveFile = useCallback(async () => {
    const snapshot = stateRef.current
    const path = snapshot.active
    if (!path || snapshot.saving) return
    if (snapshot.project.readOnly) {
      showToast(liveText.current.tr("This shared project is read-only for your role"), true)
      return
    }
    const value = snapshot.draft[path]
    if (value === undefined) return
    if (value === snapshot.saved[path]) return
    savingPath.current = path
    setSaving(true)
    try {
      await ensureDesktopReady()
      if (savingPath.current !== path) return
      await api(
        `/api/projects/${snapshot.project.id}/file?path=${encodeURIComponent(path)}`,
        {
          method: "PUT",
          headers: { "content-type": "text/plain; charset=utf-8" },
          body: value,
        },
      )
      if (savingPath.current !== path) return
      setSaved((current) => ({ ...current, [path]: value }))
      showToast(liveText.current.tr("Saved {0}", baseName(path)))
    } catch (error) {
      showToast(
        error instanceof Error ? error.message : liveText.current.tr("could not save the file"),
        true,
      )
    } finally {
      savingPath.current = null
      setSaving(false)
    }
  }, [liveText, showToast])

  const closeTab = useCallback(
    (path: string) => {
      if (
        dirtyRef.current[path] &&
        !window.confirm(liveText.current.tr("Discard unsaved changes to {0}?", baseName(path)))
      ) {
        return
      }
      stale.current.delete(path)
      releaseFile(path)
      if (savingPath.current === path) savingPath.current = null
      setPinned((current) => current.filter((item) => item !== path))
      setTabs((current) => {
        const next = current.filter((item) => item !== path)
        setActive((currentActive) => {
          if (currentActive !== path) return currentActive
          const pins = pinnedRef.current.filter((item) =>
            current.includes(item),
          )
          const ordered = [
            ...pins,
            ...current.filter((item) => !pins.includes(item)),
          ]
          const at = ordered.indexOf(path)
          return ordered[at + 1] ?? ordered[at - 1] ?? null
        })
        return next
      })
    },
    [liveText, releaseFile],
  )

  const togglePin = useCallback((path: string) => {
    setPinned((current) =>
      current.includes(path)
        ? current.filter((item) => item !== path)
        : [...current, path],
    )
  }, [])

  // Leaving the editor for the project list is guarded like closing a tab:
  // modified files ask first; cancel keeps the file and the focus right here.
  const requestBack = useCallback(() => {
    if (hasDirty && !confirmDiscard()) return
    onBack()
  }, [hasDirty, onBack])

  const ensureQuickFiles = useCallback(async () => {
    if (quickFiles) return
    setQuickError("")
    try {
      const body = await api<{ files?: string[] }>(
        `/api/projects/${project.id}/search`,
      )
      setQuickFiles(body.files ?? [])
    } catch (error) {
      setQuickError(error instanceof Error ? error.message : liveText.current.tr("Search failed"))
    }
  }, [liveText, project.id, quickFiles])

  const openQuickOpen = useCallback(() => {
    setQuickOpen(true)
    setQuickQuery("")
    setQuickIndex(0)
    void ensureQuickFiles()
    window.setTimeout(() => quickInputRef.current?.focus(), 30)
  }, [ensureQuickFiles])

  // Modal IDE chrome follows the app-wide Back contract: the quick-open
  // palette and the phone explorer (backdrop overlay) dismiss on Back
  // before it can leave the project.
  useBackLayer(quickOpen, () => setQuickOpen(false), { name: "quick-open" })
  useBackLayer(sidebar, () => setSidebar(false), {
    name: "explorer",
    enabled: mobile,
  })

  const results = useMemo(
    () =>
      quickOpen
        ? fuzzyFilterFiles(quickFiles ?? [], project.path, quickQuery)
        : [],
    [project.path, quickFiles, quickOpen, quickQuery],
  )

  useEffect(() => {
    setQuickIndex((current) =>
      Math.min(current, Math.max(results.length - 1, 0)),
    )
  }, [results.length])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const mod = event.ctrlKey || event.metaKey
      if (mod && event.key.toLowerCase() === "s") {
        event.preventDefault()
        void saveFile()
        return
      }
      if (mod && event.key.toLowerCase() === "p") {
        event.preventDefault()
        openQuickOpen()
        return
      }
      if (mod && event.key === "`") {
        event.preventDefault()
        showPanelRef.current("terminal")
      }
    }
    window.addEventListener("keydown", onKey, true)
    return () => window.removeEventListener("keydown", onKey, true)
  }, [openQuickOpen, saveFile])

  const quickPick = useCallback(
    (path: string) => {
      setQuickOpen(false)
      void openFile(path)
    },
    [openFile],
  )

  function rows(entries: TreeEntry[], depth: number): ReactNode[] {
    const out: ReactNode[] = []
    for (const entry of entries) {
      const isOpen = expanded[entry.path] === true
      const selected = active === entry.path
      const kids = children[entry.path]
      out.push(
        <Box
          key={entry.path}
          onClick={() => {
            if (entry.isDir) toggleDir(entry.path)
            else void openFile(entry.path)
          }}
          sx={{
            display: "flex",
            alignItems: "center",
            gap: "2px",
            height: 22,
            paddingRight: 1,
            cursor: "pointer",
            backgroundColor: selected ? vscode.listActive : undefined,
            color: vscode.sidebarFg,
            fontSize: 13,
            whiteSpace: "nowrap",
            "&:hover": {
              backgroundColor: selected ? vscode.listActive : vscode.listHover,
            },
          }}
        >
          <Box
            sx={{
              display: "flex",
              alignItems: "center",
              flexShrink: 0,
              width: depth * 8 + 12,
              justifyContent: "flex-end",
            }}
          >
            {entry.isDir ? <Chevron open={isOpen} /> : null}
          </Box>
          {entry.isDir ? (
            <FolderGlyph open={isOpen} />
          ) : (
            <FileGlyph token={iconForFile(entry.name)} />
          )}
          <Box
            Element="span"
            sx={{ overflow: "hidden", textOverflow: "ellipsis" }}
          >
            {entry.name}
          </Box>
        </Box>,
      )
      if (entry.isDir && isOpen) {
        if (kids) out.push(...rows(kids, depth + 1))
        else
          out.push(
            <Box
              key={`loading-${entry.path}`}
              sx={{
                display: "flex",
                alignItems: "center",
                height: 22,
                paddingLeft: depth * 8 + 32,
                color: vscode.muted,
                fontSize: 12,
              }}
            >
              {tr("Loading…")}
            </Box>,
          )
      }
    }
    return out
  }

  const activeBase = active ? baseName(active) : null
  const activePreview = active ? previews[active] : undefined

  return (
    <VscodeContext.Provider value={vscode}>
      <Box
        sx={{
          display: "flex",
          flexDirection: "column",
          height: "100%",
          minHeight: 0,
          position: "relative",
          fontFamily: uiFont,
          backgroundColor: vscode.editorBg,
          color: vscode.editorFg,
          overflow: "hidden",
        }}
      >
        <SelectedDestination page="projects" id={project.id}
          child={active && !loadingFile && (saved[active] !== undefined || activePreview) ? active : undefined} />
        {/* Title bar */}
        <Box
          sx={{
            display: "flex",
            alignItems: "center",
            height: 35,
            flexShrink: 0,
            backgroundColor: vscode.titleBarBg,
            color: vscode.titleBarFg,
            fontSize: 12,
            padding: "0 8px",
            gap: 1,
          }}
        >
          <TitleBarIcon label={tr("Back to projects")} onClick={requestBack}>
            <ArrowBackIcon width={18} height={18} />
          </TitleBarIcon>
          <TitleBarIcon
            label={sidebar ? tr("Hide explorer") : tr("Show explorer")}
            onClick={() => setSidebar((current) => !current)}
          >
            <DescriptionIcon width={18} height={18} />
          </TitleBarIcon>
          <TitleBarIcon
            label={
              panelOpen && panelTab === "terminal"
                ? tr("Hide terminal")
                : tr("Show terminal")
            }
            active={panelOpen && panelTab === "terminal"}
            onClick={() => showPanel("terminal")}
          >
            <TerminalIcon width={18} height={18} />
          </TitleBarIcon>
          <TitleBarIcon
            label={
              panelOpen && panelTab === "thread" ? tr("Hide thread") : tr("Show thread")
            }
            active={panelOpen && panelTab === "thread"}
            onClick={() => showPanel("thread")}
          >
            <ChatIcon width={18} height={18} />
          </TitleBarIcon>
          <Box
            sx={{
              flex: 1,
              textAlign: "center",
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
          >
            {activeBase ? `${activeBase} — ${project.name}` : project.name}
          </Box>
          <Box sx={{ maxWidth: mobile ? "50%" : 240, overflow: "auto" }}>
            {active && !dirtyRef.current[active] && !loadingFile &&
              (saved[active] !== undefined || activePreview) && <FileActions path={active} />}
          </Box>
        </Box>

        {/* Body */}
        <Box sx={{ display: "flex", flex: 1, minHeight: 0 }}>
          {/* Activity bar */}
          {!mobile ? (
            <Box
              sx={{
                width: 48,
                flexShrink: 0,
                backgroundColor: vscode.activityBarBg,
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                paddingTop: 1,
                gap: "2px",
              }}
            >
              <ActivityIcon
                label={tr("Explorer")}
                active={sidebar}
                onClick={() => setSidebar((current) => !current)}
              >
                <DescriptionIcon width={24} height={24} />
              </ActivityIcon>
              <ActivityIcon
                label={tr("Quick open")}
                active={false}
                onClick={openQuickOpen}
              >
                <SearchIcon width={24} height={24} />
              </ActivityIcon>
            </Box>
          ) : null}

          {/* Explorer */}
          {sidebar ? (
            <Box
              onClick={(event) => event.stopPropagation()}
              sx={{
                ...(mobile
                  ? {
                      position: "absolute",
                      left: 0,
                      top: 35,
                      bottom: 0,
                      zIndex: 30,
                      boxShadow: "0 0 12px rgba(0,0,0,0.6)",
                    }
                  : {}),
                width: mobile ? "min(75vw, 280px)" : 240,
                flexShrink: 0,
                backgroundColor: vscode.sidebarBg,
                display: "flex",
                flexDirection: "column",
                minHeight: 0,
                borderRight: `1px solid ${vscode.border}`,
              }}
            >
              <Box
                sx={{
                  fontSize: 11,
                  letterSpacing: "0.04em",
                  color: vscode.sectionHeaderFg,
                  padding: "8px 20px 8px 20px",
                  flexShrink: 0,
                }}
              >
                {tr("EXPLORER")}
              </Box>
              <Box
                sx={{
                  display: "flex",
                  alignItems: "center",
                  gap: "2px",
                  padding: "3px 8px 3px 12px",
                  fontSize: 11,
                  fontWeight: 700,
                  letterSpacing: "0.02em",
                  textTransform: "uppercase",
                  color: vscode.sidebarFg,
                  flexShrink: 0,
                }}
              >
                <Chevron open />
                <Box
                  Element="span"
                  sx={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis" }}
                >
                  {project.name}
                </Box>
                <IconAction
                  label={tr("Refresh explorer")}
                  onClick={() => {
                    setChildren({})
                    void refreshTree()
                  }}
                >
                  <RefreshIcon width={14} height={14} />
                </IconAction>
              </Box>
              <Box
                sx={{
                  flex: 1,
                  overflowY: "auto",
                  overflowX: "hidden",
                  minHeight: 0,
                  "&::-webkit-scrollbar": { width: 10 },
                  "&::-webkit-scrollbar-thumb": {
                    background: vscode.scrollbar,
                    borderRadius: 0,
                  },
                }}
              >
                {treeError ? (
                  <div role="alert" style={{ padding: 12 }}>
                    {treeError} <button type="button" onClick={refreshTree}>{tr("Retry")}</button>
                  </div>
                ) : root === null ? (
                  <Box
                    sx={{
                      display: "flex",
                      justifyContent: "center",
                      paddingTop: 3,
                    }}
                  >
                    <CircularProgress size={1.4} />
                  </Box>
                ) : root.length === 0 ? (
                  <Box
                    sx={{
                      padding: "8px 20px",
                      color: vscode.muted,
                      fontSize: 12,
                    }}
                  >
                    {tr("Empty project — ask the agent to add files.")}
                  </Box>
                ) : (
                  rows(root, 0)
                )}
              </Box>
            </Box>
          ) : null}

          {/* Editor area */}
          <Box
            ref={editorColRef}
            sx={{
              flex: 1,
              minWidth: 0,
              display: "flex",
              flexDirection: "column",
              position: "relative",
              minHeight: 0,
            }}
          >
            {/* Tabs */}
            <Box
              sx={{
                display: "flex",
                alignItems: "stretch",
                height: 35,
                flexShrink: 0,
                backgroundColor: vscode.tabBarBg,
                overflowX: "auto",
                overflowY: "hidden",
                "&::-webkit-scrollbar": { height: 3 },
                "&::-webkit-scrollbar-thumb": { background: vscode.scrollbar },
              }}
            >
              {orderedTabs.map((path) => {
                const isActive = path === active
                const isDirty = dirty[path] === true
                const isPinned = pinned.includes(path)
                const showActions = mobile || isActive || hoverTab === path
                return (
                  <Box
                    key={path}
                    onClick={() => setActive(path)}
                    onDoubleClick={() => {
                      if (!isPinned) togglePin(path)
                    }}
                    onMouseEnter={() => setHoverTab(path)}
                    onMouseLeave={() =>
                      setHoverTab((current) =>
                        current === path ? null : current,
                      )
                    }
                    onAuxClick={(event) => {
                      if (event.button !== 1) return
                      event.preventDefault()
                      closeTab(path)
                    }}
                    sx={{
                      display: "flex",
                      alignItems: "center",
                      gap: "6px",
                      padding: "0 4px 0 12px",
                      backgroundColor: isActive
                        ? vscode.tabActiveBg
                        : vscode.tabInactiveBg,
                      color: isActive ? vscode.tabActiveFg : vscode.tabFg,
                      fontSize: 13,
                      cursor: "pointer",
                      flexShrink: 0,
                      borderRight: `1px solid ${vscode.tabBorder}`,
                      position: "relative",
                    }}
                  >
                    <FileGlyph token={iconForFile(baseName(path))} size={15} />
                    <Box Element="span" sx={{ whiteSpace: "nowrap" }}>
                      {baseName(path)}
                    </Box>
                    {isDirty ? (
                      <Box
                        sx={{
                          width: 8,
                          height: 8,
                          borderRadius: "50%",
                          flexShrink: 0,
                          backgroundColor: vscode.tabActiveFg,
                        }}
                      />
                    ) : null}
                    <TabAction
                      label={isPinned ? tr("Unpin") : tr("Pin")}
                      hidden={!showActions && !isPinned}
                      onClick={() => togglePin(path)}
                    >
                      <PushPinIcon
                        width={14}
                        height={14}
                        style={{
                          transform: isPinned
                            ? "rotate(0deg)"
                            : "rotate(45deg)",
                          opacity: isPinned ? 1 : 0.85,
                        }}
                      />
                    </TabAction>
                    <TabAction
                      label={tr("Close")}
                      hidden={!showActions}
                      onClick={() => closeTab(path)}
                    >
                      <CloseIcon width={14} height={14} />
                    </TabAction>
                  </Box>
                )
              })}
            </Box>

            {/* Breadcrumbs */}
            {active ? (
              <Box
                sx={{
                  display: "flex",
                  alignItems: "center",
                  gap: "2px",
                  height: 22,
                  flexShrink: 0,
                  padding: "0 12px",
                  fontSize: 12,
                  color: vscode.breadcrumbFg,
                  backgroundColor: vscode.editorBg,
                  overflow: "hidden",
                  whiteSpace: "nowrap",
                }}
              >
                {pathSegments(relPath(project.path, active)).map(
                  (segment, index, all) => (
                    <Box
                      key={all.slice(0, index + 1).join("/")}
                      sx={{ display: "flex", alignItems: "center", gap: "2px" }}
                    >
                      {index > 0 ? (
                        <ChevronRightIcon width={14} height={14} />
                      ) : null}
                      {index === all.length - 1 ? (
                        <FileGlyph token={iconForFile(segment)} size={13} />
                      ) : null}
                      <Box Element="span">{segment}</Box>
                    </Box>
                  ),
                )}
              </Box>
            ) : null}

            {/* File surface */}
            <Box sx={{ flex: 1, minHeight: 0, position: "relative" }}>
              {loadingFile && active ? (
                <Box
                  sx={{
                    position: "absolute",
                    inset: 0,
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <CircularProgress size={1.6} />
                </Box>
              ) : null}
              {!loadingFile && active && activePreview ? (
                activePreview.kind === "image" ? (
                  <Box
                    sx={{
                      height: "100%",
                      overflow: "auto",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      padding: 2,
                    }}
                  >
                    <Box
                      Element="img"
                      src={activePreview.src}
                      alt={activeBase ?? "preview"}
                      sx={{
                        maxWidth: "100%",
                        maxHeight: "100%",
                        objectFit: "contain",
                      }}
                    />
                  </Box>
                ) : (
                  <Box
                    sx={{
                      height: "100%",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      color: vscode.muted,
                      fontSize: 13,
                    }}
                  >
                    {tr("This binary file cannot be displayed.")}
                  </Box>
                )
              ) : null}
              {!loadingFile && active && !activePreview && saved[active] === undefined ? (
                <div role="alert" style={{ padding: 16 }}>
                  {tr("Could not load ")}{baseName(active)}. <button type="button" onClick={() => openFile(active)}>{tr("Retry")}</button>
                </div>
              ) : null}
              {!loadingFile && active && !activePreview && saved[active] !== undefined ? (
                draft[active] !== undefined ? (
                  <Editor
                    path={active}
                    language={languageFor(active)}
                    value={draft[active]}
                    theme={mode === "dark" ? "vs-dark" : "vs"}
                    options={EDITOR_OPTIONS}
                    beforeMount={applyTsDefaults}
                    loading={<CircularProgress size={1.6} />}
                    onMount={(editor) => {
                      editorRef.current = editor
                      const trackModel = () => {
                        const model = editor.getModel()
                        const path = stateRef.current.active
                        if (model && path) models.current.set(path, model)
                      }
                      trackModel()
                      editor.onDidChangeModel(trackModel)
                      editor.onDidDispose(() => {
                        if (editorRef.current === editor)
                          editorRef.current = null
                      })
                      editor.onDidChangeCursorPosition((event) => {
                        setCursor({
                          ln: event.position.lineNumber,
                          col: event.position.column,
                        })
                      })
                    }}
                    onChange={(value) => {
                      if (active === null) return
                      cancelRead(active)
                      const text = value ?? ""
                      setDraft((current) => ({ ...current, [active]: text }))
                    }}
                  />
                ) : null
              ) : null}
              {!active && !loadingFile ? (
                <Box
                  sx={{
                    height: "100%",
                    display: "flex",
                    flexDirection: "column",
                    alignItems: "center",
                    justifyContent: "center",
                    gap: 1,
                    color: vscode.watermarkFg,
                  }}
                >
                  <Typography
                    sx={{
                      fontSize: 42,
                      fontWeight: 200,
                      letterSpacing: "0.02em",
                    }}
                  >
                    {project.name}
                  </Typography>
                  <Box sx={{ fontSize: 13, color: vscode.muted }}>
                    {tr("Open a file from the explorer")}
                  </Box>
                  {!mobile ? (
                    <Box
                      sx={{
                        display: "flex",
                        flexDirection: "column",
                        gap: "4px",
                        marginTop: 2,
                        fontSize: 12,
                      }}
                    >
                      <ShortcutRow keys="Ctrl+P" text={tr("Quick open a file")} />
                      <ShortcutRow keys="Ctrl+S" text={tr("Save the active file")} />
                      <ShortcutRow
                        keys="Ctrl+`"
                        text={tr("Toggle the terminal panel")}
                      />
                    </Box>
                  ) : null}
                </Box>
              ) : null}
            </Box>

            {panelOpen || termStarted ? (
              <Box
                sx={{
                  display: panelOpen ? "flex" : "none",
                  height: panelHeight,
                  flexShrink: 0,
                  flexDirection: "column",
                  borderTop: `1px solid ${vscode.border}`,
                  backgroundColor: vscode.editorBg,
                  minHeight: 0,
                  position: "relative",
                }}
              >
                <Box
                  title={tr("Resize panel")}
                  aria-label={tr("Resize panel")}
                  onPointerDown={(event) => {
                    event.preventDefault()
                    const startY = event.clientY
                    const startH = panelHeight
                    const parent =
                      editorColRef.current?.clientHeight ?? window.innerHeight
                    const max = Math.max(200, Math.floor(parent * 0.7))
                    const move = (ev: PointerEvent) => {
                      const next = startH - (ev.clientY - startY)
                      setPanelHeight(Math.min(max, Math.max(160, next)))
                    }
                    const up = () => {
                      window.removeEventListener("pointermove", move)
                      window.removeEventListener("pointerup", up)
                    }
                    window.addEventListener("pointermove", move)
                    window.addEventListener("pointerup", up)
                  }}
                  sx={{
                    position: "absolute",
                    top: -3,
                    left: 0,
                    right: 0,
                    height: 6,
                    cursor: "row-resize",
                    zIndex: 2,
                  }}
                />
                <Box
                  role="tablist"
                  aria-label={tr("Panel")}
                  sx={{
                    display: "flex",
                    alignItems: "stretch",
                    height: 35,
                    flexShrink: 0,
                    backgroundColor: vscode.sidebarBg,
                    borderBottom: `1px solid ${vscode.border}`,
                  }}
                >
                  <PanelTabButton
                    label="Terminal"
                    active={panelTab === "terminal"}
                    onClick={() => selectPanelTab("terminal")}
                  >
                    <TerminalIcon width={14} height={14} />
                  </PanelTabButton>
                  <PanelTabButton
                    label={tr("Thread")}
                    active={panelTab === "thread"}
                    onClick={() => selectPanelTab("thread")}
                  >
                    <ChatIcon width={14} height={14} />
                  </PanelTabButton>
                  {panelTab === "terminal" ? (
                    <Box
                      Element="span"
                      sx={{
                        alignSelf: "center",
                        color: vscode.muted,
                        fontSize: 12,
                        marginLeft: "4px",
                      }}
                    >
                      bash — {project.name}
                    </Box>
                  ) : null}
                  <Box sx={{ flex: 1 }} />
                  {panelTab === "terminal" ? (
                    <Box
                      sx={{ display: "flex", alignItems: "center", pr: "4px" }}
                    >
                      <IconAction
                        label={tr("Kill terminal")}
                        onClick={() => {
                          setTermStarted(false)
                          setPanelOpen(false)
                        }}
                      >
                        <DeleteIcon width={15} height={15} />
                      </IconAction>
                    </Box>
                  ) : null}
                  <Box
                    sx={{ display: "flex", alignItems: "center", pr: "6px" }}
                  >
                    <IconAction
                      label={tr("Hide panel")}
                      onClick={() => setPanelOpen(false)}
                    >
                      <ChevronDownIcon width={16} height={16} />
                    </IconAction>
                  </Box>
                </Box>
                <Box
                  sx={{
                    flex: 1,
                    minHeight: 0,
                    display: "flex",
                    flexDirection: "column",
                  }}
                >
                  {termStarted ? (
                    <Box
                      sx={{
                        display:
                          panelOpen && panelTab === "terminal"
                            ? "flex"
                            : "none",
                        flex: 1,
                        minHeight: 0,
                      }}
                    >
                      <ProjectTerminal
                        project={project}
                        active={panelOpen && panelTab === "terminal"}
                      />
                    </Box>
                  ) : null}
                  {panelOpen && panelTab === "thread" ? (
                    <Box
                      role="tabpanel"
                      aria-label={tr("Thread")}
                      sx={{
                        flex: 1,
                        minHeight: 0,
                        display: "flex",
                        flexDirection: "column",
                      }}
                    >
                      {threadBar}
                      <Box
                        ref={dockRef}
                        sx={{
                          flex: 1,
                          minHeight: 0,
                          display: "flex",
                          flexDirection: "column",
                          overflow: "hidden",
                        }}
                      />
                    </Box>
                  ) : null}
                </Box>
              </Box>
            ) : null}

            {/* Status bar */}
            <Box
              sx={{
                display: "flex",
                alignItems: "center",
                height: 22,
                flexShrink: 0,
                backgroundColor: vscode.statusBg,
                color: vscode.statusFg,
                fontSize: 12,
                padding: "0 8px",
                gap: 0.5,
              }}
            >
              <StatusBarItem>
                <ChevronRightIcon
                  width={13}
                  height={13}
                  style={{ transform: "rotate(180deg)" }}
                />
                <ChevronRightIcon width={13} height={13} />
                <Box Element="span" sx={{ marginLeft: "4px" }}>
                  {project.name}
                </Box>
              </StatusBarItem>
              {saving ? (
                <StatusBarItem>
                  <SaveIcon width={13} height={13} />
                  <Box Element="span" sx={{ marginLeft: "4px" }}>
                    {tr("Saving…")}
                  </Box>
                </StatusBarItem>
              ) : null}
              <Box sx={{ flex: 1 }} />
              {active ? (
                <>
                  <StatusBarItem>
                    {tr("Ln ")}{cursor.ln}{tr(", Col ")}{cursor.col}
                  </StatusBarItem>
                  <StatusBarItem>{tr("Spaces: 2")}</StatusBarItem>
                  <StatusBarItem>UTF-8</StatusBarItem>
                  <StatusBarItem>{languageFor(active)}</StatusBarItem>
                </>
              ) : null}
            </Box>

            {/* Toasts */}
            {toast ? (
              <Box
                sx={{
                  position: "absolute",
                  right: 12,
                  bottom: 34,
                  zIndex: 40,
                  backgroundColor: vscode.widgetBg,
                  border: `1px solid ${toast.error ? vscode.errorBorder : vscode.widgetBorder}`,
                  color: vscode.editorFg,
                  fontSize: 12,
                  padding: "10px 14px",
                  maxWidth: 360,
                  boxShadow: "0 4px 16px rgba(0,0,0,0.5)",
                }}
              >
                {toast.text}
              </Box>
            ) : null}

            {/* Quick open */}
            {quickOpen ? (
              <Box
                onClick={() => setQuickOpen(false)}
                sx={{
                  position: "absolute",
                  inset: 0,
                  zIndex: 50,
                  backgroundColor: "rgba(0,0,0,0.25)",
                }}
              >
                <Box
                  onClick={(event) => event.stopPropagation()}
                  sx={{
                    position: "absolute",
                    top: 0,
                    left: "50%",
                    transform: "translateX(-50%)",
                    width: "min(600px, calc(100% - 24px))",
                    marginTop: 0,
                    backgroundColor: vscode.widgetBg,
                    border: `1px solid ${vscode.widgetBorder}`,
                    boxShadow: "0 8px 24px rgba(0,0,0,0.6)",
                    display: "flex",
                    flexDirection: "column",
                    maxHeight: 440,
                  }}
                >
                  <Box
                    Element="input"
                    ref={quickInputRef}
                    value={quickQuery}
                    placeholder={tr("Search files by name")}
                    onChange={(event) => {
                      setQuickQuery((event.target as HTMLInputElement).value)
                      setQuickIndex(0)
                    }}
                    onKeyDown={(event) => {
                      if (event.key === "Escape") {
                        event.stopPropagation()
                        setQuickOpen(false)
                      } else if (event.key === "ArrowDown") {
                        event.preventDefault()
                        setQuickIndex((current) =>
                          Math.min(current + 1, results.length - 1),
                        )
                      } else if (event.key === "ArrowUp") {
                        event.preventDefault()
                        setQuickIndex((current) => Math.max(current - 1, 0))
                      } else if (event.key === "Enter") {
                        const pick = results[quickIndex]
                        if (pick) quickPick(pick)
                      }
                    }}
                    sx={{
                      backgroundColor: vscode.inputBg,
                      border: `1px solid ${vscode.focusBorder}`,
                      color: vscode.editorFg,
                      fontSize: 13,
                      padding: "6px 10px",
                      margin: "8px",
                      outline: "none",
                      fontFamily: uiFont,
                      "&::placeholder": { color: vscode.muted },
                    }}
                  />
                  <Box sx={{ overflowY: "auto", paddingBottom: 1 }}>
                    {quickError ? (
                      <div role="alert" style={{ padding: 12 }}>
                        {quickError} <button type="button" onClick={ensureQuickFiles}>{tr("Retry")}</button>
                      </div>
                    ) : quickFiles === null ? (
                      <Box
                        sx={{
                          padding: "6px 18px",
                          color: vscode.muted,
                          fontSize: 12,
                        }}
                      >
                        {tr("Loading files…")}
                      </Box>
                    ) : results.length === 0 ? (
                      <Box
                        sx={{
                          padding: "6px 18px",
                          color: vscode.muted,
                          fontSize: 12,
                        }}
                      >
                        {tr("No matching files")}
                      </Box>
                    ) : (
                      results.map((path, index) => (
                        <Box
                          key={path}
                          onClick={() => quickPick(path)}
                          onMouseEnter={() => setQuickIndex(index)}
                          sx={{
                            display: "flex",
                            alignItems: "center",
                            gap: "8px",
                            padding: "4px 12px",
                            fontSize: 13,
                            cursor: "pointer",
                            color: vscode.editorFg,
                            backgroundColor:
                              index === quickIndex
                                ? vscode.quickActiveBg
                                : undefined,
                          }}
                        >
                          <FileGlyph
                            token={iconForFile(baseName(path))}
                            size={15}
                          />
                          <Box Element="span">{baseName(path)}</Box>
                          <Box
                            Element="span"
                            sx={{
                              color: vscode.muted,
                              fontSize: 11,
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                            }}
                          >
                            {relPath(project.path, dirName(path))}
                          </Box>
                        </Box>
                      ))
                    )}
                  </Box>
                </Box>
              </Box>
            ) : null}
          </Box>
        </Box>
        {mobile && sidebar ? (
          <Box
            onClick={() => setSidebar(false)}
            sx={{
              position: "absolute",
              inset: 0,
              zIndex: 25,
              backgroundColor: "rgba(0,0,0,0.35)",
            }}
          />
        ) : null}
      </Box>
    </VscodeContext.Provider>
  )
}

function TitleBarIcon({
  label,
  onClick,
  children,
  active = false,
}: {
  label: string
  onClick: () => void
  children: ReactNode
  active?: boolean
}) {
  const vscode = useVscode()
  return (
    // A native button: screen readers announce a real control and
    // Enter/Space work without role patches.
    <Box
      Element="button"
      type="button"
      title={label}
      aria-label={label}
      aria-pressed={active}
      onClick={onClick}
      sx={{
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        width: 32,
        height: 26,
        borderRadius: "5px",
        cursor: "pointer",
        color: active ? vscode.activityBarActiveFg : vscode.titleBarFg,
        backgroundColor: active ? vscode.hoverOverlay : "transparent",
        border: "none",
        padding: 0,
        "&:hover": { backgroundColor: vscode.hoverOverlay },
        "&:focus-visible": {
          outline: "2px solid",
          outlineColor: vscode.activityBarActiveFg,
          outlineOffset: 1,
        },
      }}
    >
      {children}
    </Box>
  )
}

function PanelTabButton({
  label,
  active,
  onClick,
  children,
}: {
  label: string
  active: boolean
  onClick: () => void
  children: ReactNode
}) {
  const vscode = useVscode()
  return (
    <Box
      Element="button"
      type="button"
      role="tab"
      aria-selected={active}
      aria-label={label}
      onClick={onClick}
      sx={{
        display: "flex",
        alignItems: "center",
        gap: "6px",
        height: 35,
        padding: "0 12px",
        cursor: "pointer",
        flexShrink: 0,
        fontSize: 13,
        color: active ? vscode.tabActiveFg : vscode.tabFg,
        borderTop: `2px solid ${active ? vscode.statusBg : "transparent"}`,
        borderLeft: "none",
        borderRight: "none",
        borderBottom: "none",
        backgroundColor: "transparent",
        "&:hover": { color: vscode.tabActiveFg },
        "&:focus-visible": {
          outline: "2px solid",
          outlineColor: vscode.statusBg,
          outlineOffset: -2,
        },
      }}
    >
      {children}
      <Box Element="span">{label}</Box>
    </Box>
  )
}

function ActivityIcon({
  label,
  active,
  onClick,
  children,
}: {
  label: string
  active: boolean
  onClick: () => void
  children: ReactNode
}) {
  const vscode = useVscode()
  return (
    <Box
      Element="button"
      type="button"
      title={label}
      aria-label={label}
      aria-pressed={active}
      onClick={onClick}
      sx={{
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        width: 48,
        height: 48,
        cursor: "pointer",
        color: active ? vscode.activityBarActiveFg : vscode.activityBarFg,
        border: "none",
        borderLeft: `2px solid ${active ? vscode.activityBarActiveFg : "transparent"}`,
        backgroundColor: "transparent",
        padding: 0,
        "&:hover": { color: vscode.activityBarActiveFg },
        "&:focus-visible": {
          outline: "2px solid",
          outlineColor: vscode.activityBarActiveFg,
          outlineOffset: -2,
        },
      }}
    >
      {children}
    </Box>
  )
}

function TabAction({
  label,
  hidden,
  onClick,
  children,
}: {
  label: string
  hidden: boolean
  onClick: () => void
  children: ReactNode
}) {
  const vscode = useVscode()
  if (hidden)
    // Layout slot only: a hidden action is not focusable markup pretending
    // to be disabled.
    return <Box sx={{ width: 22, height: 22, flexShrink: 0 }} aria-hidden />
  return (
    <Box
      Element="button"
      type="button"
      title={label}
      aria-label={label}
      onClick={(event) => {
        event.stopPropagation()
        onClick()
      }}
      onDoubleClick={(event) => event.stopPropagation()}
      sx={{
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        width: 22,
        height: 22,
        flexShrink: 0,
        borderRadius: "5px",
        border: "none",
        padding: 0,
        backgroundColor: "transparent",
        color: "inherit",
        cursor: "pointer",
        "&:hover": { backgroundColor: vscode.hoverOverlay },
        "&:focus-visible": {
          outline: "2px solid",
          outlineColor: vscode.statusBg,
          outlineOffset: 1,
        },
      }}
    >
      {children}
    </Box>
  )
}

function IconAction({
  label,
  onClick,
  children,
}: {
  label: string
  onClick: () => void
  children: ReactNode
}) {
  const vscode = useVscode()
  return (
    <Box
      Element="button"
      type="button"
      title={label}
      aria-label={label}
      onClick={(event) => {
        event.stopPropagation()
        onClick()
      }}
      sx={{
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        width: 20,
        height: 20,
        borderRadius: "4px",
        cursor: "pointer",
        color: vscode.sidebarFg,
        border: "none",
        padding: 0,
        backgroundColor: "transparent",
        "&:hover": { backgroundColor: vscode.hoverOverlay },
        "&:focus-visible": {
          outline: "2px solid",
          outlineColor: vscode.statusBg,
          outlineOffset: 1,
        },
      }}
    >
      {children}
    </Box>
  )
}

function StatusBarItem({ children }: { children: ReactNode }) {
  const vscode = useVscode()
  return (
    <Box
      sx={{
        display: "flex",
        alignItems: "center",
        height: 22,
        padding: "0 8px",
        whiteSpace: "nowrap",
        "&:hover": { backgroundColor: vscode.hoverOverlay },
      }}
    >
      {children}
    </Box>
  )
}

function ShortcutRow({ keys, text }: { keys: string; text: string }) {
  const vscode = useVscode()
  return (
    <Box sx={{ display: "flex", gap: "8px", alignItems: "center" }}>
      <Box
        Element="kbd"
        sx={{
          backgroundColor: vscode.inputBg,
          border: `1px solid ${vscode.widgetBorder}`,
          borderRadius: "3px",
          padding: "1px 6px",
          fontFamily: monoFont,
          fontSize: 11,
        }}
      >
        {keys}
      </Box>
      <Box Element="span">{text}</Box>
    </Box>
  )
}
