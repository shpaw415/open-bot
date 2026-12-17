import type { ActionObservation } from "./action-observation"
import type { CdpSocket, ChildFrameTarget } from "./cdp"
import {
  activeDialog,
  type DialogInfo,
  type DialogRecord,
  newDialogRecord,
  observeDialog,
  type PageBinding,
} from "./page-dialogs"
import { redactBrowserText, redactBrowserUrl } from "./privacy"

// How `read` sends a built-in probe to the page: one expression, placed in
// expression position. A probe is therefore a single expression — leading
// `const` declarations parse only in statement context, which is where a
// test that wraps the probe in `new Function(probe)` runs it (#316: the
// focused read was a SyntaxError on every page and passed everywhere else).
export function readExpression(probe: string): string {
  return `(()=>({observation:{url:location.href,title:document.title,readyState:document.readyState,hasRoot:!!document.documentElement,hasBody:!!document.body,contentType:document.contentType},value:(${probe})}))()`
}

export type NavigationOutcome =
  | "ready"
  | "loading"
  | "blocked_dialog"
  | "failed"
  | "unknown"
export type DispatchState = "not_sent" | "acknowledged" | "unknown"
export type DocumentState = {
  readyState: string
  hasRoot: boolean
  hasBody: boolean
  contentType: string
}
export function documentReadable(document: DocumentState): boolean {
  return (
    (document.readyState === "interactive" ||
      document.readyState === "complete") &&
    document.hasRoot &&
    (document.contentType !== "text/html" || document.hasBody)
  )
}
export type NavigationState = {
  outcome: NavigationOutcome
  dispatch: DispatchState
  targetId: string
  browserEpoch: string
  elapsedMs: number
  observedAt?: number
  frameId?: string
  loaderId?: string
  requestedUrl?: string
  document?: DocumentState
  dialog?: DialogInfo
  code?: string
  detail?: string
  nextAction: "none" | "wait" | "inspect" | "resolve_dialog"
}
export type PageReceipt = {
  action?: ActionObservation
  url: string
  title: string
  heading?: string
  text?: string
  navigation?: NavigationState
}
export class BrowserOperationError extends Error {
  constructor(
    public receipt: PageReceipt,
    message?: string,
  ) {
    super(
      message ??
        (receipt.navigation?.outcome === "blocked_dialog"
          ? "Browser dialog is pending; resolve it explicitly. The tab and draft were preserved."
          : "Browser outcome is unverified; inspect the existing target before repeating an action. Do not reload or replay it blindly."),
    )
  }
}

type Frame = { id: string; loaderId: string; url: string }
type Context = { id: number; uniqueId?: string }
type Sample = {
  value: unknown
  observation: DocumentState & { url: string; title: string }
  observedAt: number
}
type ProtocolEvent = {
  method?: string
  params?: {
    frame?: Frame & { parentId?: string }
    frameId?: string
    url?: string
    loaderId?: string
    name?: string
    executionContextId?: number
    context?: {
      id?: number
      uniqueId?: string
      auxData?: { isDefault?: boolean; frameId?: string }
    }
  }
}
type FrameTreeNode = {
  frame?: { id?: string; loaderId?: string; url?: string }
  childFrames?: FrameTreeNode[]
}

function findFrameInTree(
  node: FrameTreeNode | undefined,
  frameId: string,
): { id?: string; loaderId?: string; url?: string } | null {
  if (!node) return null
  if (node.frame?.id === frameId) return node.frame
  for (const child of node.childFrames ?? []) {
    const hit = findFrameInTree(child, frameId)
    if (hit) return hit
  }
  return null
}

type RuntimeResult = {
  result?: { value?: unknown }
  exceptionDetails?: { text?: string; exception?: { description?: string } }
}

const CONTEXT_CHANGED =
  /cannot find context|context.*destroyed|execution context.*not|navigated or closed|inspected target/i
export function contextChanged(error: unknown) {
  return error instanceof Error && CONTEXT_CHANGED.test(error.message)
}

// A session observes exactly one target. Only fixed, built-in read probes may
// retry a torn-down context; caller-authored JavaScript has its own one-shot API.
export class PageSession {
  dispatch: DispatchState = "not_sent"
  frame: Frame | null = null
  requestedUrl?: string
  crashed = false
  private contexts = new Map<string, Context>()
  private dialogRecord: DialogRecord
  private unsubscribe?: () => void
  private sample: Sample | null = null
  private withinDocument = 0
  private loaded = new Set<string>()
  private dialogWaiters = new Set<() => void>()
  private initialized = false

  constructor(
    readonly socket: CdpSocket,
    readonly binding: PageBinding,
    private remoteDialog: () => DialogRecord | null = () => null,
    private initialUrl = "",
    readonly startedAt = Date.now(),
    readonly frameTarget?: ChildFrameTarget,
  ) {
    this.dialogRecord = newDialogRecord(binding)
    if (frameTarget) {
      this.frame = { id: frameTarget.frameId, loaderId: "", url: frameTarget.url }
      if (frameTarget.contextId !== undefined) {
        this.contexts.set(frameTarget.frameId, { id: frameTarget.contextId })
      }
    }
    this.unsubscribe = socket.onEvent?.((raw) => this.receive(raw))
  }

  receive(raw: unknown) {
    const message = raw as (ProtocolEvent & { sessionId?: string }) | null
    const expectedSession = this.frameTarget?.sessionId
    if (expectedSession) {
      if (message?.sessionId !== expectedSession) return
    } else if (message?.sessionId) {
      return
    }
    const params = message?.params ?? {}
    const dialog = observeDialog(this.dialogRecord, raw)
    if (dialog) {
      this.dialogRecord = dialog
      for (const wake of this.dialogWaiters) wake()
    }
    if (message?.method === "Page.frameNavigated") {
      if (this.frameTarget && !this.frameTarget.sessionId) {
        if (params.frame?.id === this.frameTarget.frameId)
          this.setFrame(params.frame)
      } else if (!params.frame?.parentId) {
        this.setFrame(params.frame)
      }
    }
    if (
      message?.method === "Page.navigatedWithinDocument" &&
      this.frame &&
      params.frameId === this.frame.id
    ) {
      this.frame.url = String(params.url ?? this.frame.url)
      this.withinDocument++
    }
    if (message?.method === "Runtime.executionContextsCleared")
      this.contexts.clear()
    if (message?.method === "Runtime.executionContextDestroyed") {
      for (const [frame, context] of this.contexts)
        if (context.id === params.executionContextId)
          this.contexts.delete(frame)
    }
    if (message?.method === "Runtime.executionContextCreated") {
      const context = params.context
      if (
        context?.auxData?.isDefault &&
        typeof context.auxData.frameId === "string" &&
        typeof context.id === "number"
      )
        this.contexts.set(context.auxData.frameId, {
          id: context.id,
          ...(typeof context.uniqueId === "string"
            ? { uniqueId: context.uniqueId }
            : {}),
        })
    }
    if (message?.method === "Inspector.targetCrashed") {
      this.crashed = true
      for (const wake of this.dialogWaiters) wake()
    }
    if (
      message?.method === "Page.lifecycleEvent" &&
      params.frameId &&
      params.loaderId &&
      (params.name === "DOMContentLoaded" || params.name === "load")
    )
      this.loaded.add(`${params.frameId}:${params.loaderId}`)
  }

  private setFrame(value: unknown) {
    const raw = value as {
      id?: unknown
      loaderId?: unknown
      url?: unknown
    } | null
    if (raw && typeof raw.id === "string")
      this.frame = {
        id: raw.id,
        loaderId: String(raw.loaderId ?? ""),
        url: String(raw.url ?? ""),
      }
  }

  dialog() {
    if (this.crashed) return null
    return activeDialog(this.dialogRecord, this.remoteDialog())
  }
  close() {
    this.unsubscribe?.()
  }

  receipt(
    outcome: NavigationOutcome,
    code?: string,
    detail?: string,
  ): PageReceipt {
    const value = this.sample?.value as Record<string, unknown> | null
    const document = this.sample?.observation
    const dialog = this.dialog()
    return {
      url: redactBrowserUrl(
        document?.url ?? this.frame?.url ?? this.initialUrl,
      ),
      title: redactBrowserText(String(value?.title ?? document?.title ?? "")),
      ...(typeof value?.heading === "string"
        ? { heading: redactBrowserText(value.heading) }
        : {}),
      ...(typeof value?.text === "string"
        ? { text: redactBrowserText(value.text) }
        : {}),
      navigation: {
        outcome,
        dispatch: this.dispatch,
        ...this.binding,
        elapsedMs: Date.now() - this.startedAt,
        ...(this.sample ? { observedAt: this.sample.observedAt } : {}),
        ...(this.frame
          ? { frameId: this.frame.id, loaderId: this.frame.loaderId }
          : {}),
        ...(this.requestedUrl
          ? { requestedUrl: redactBrowserUrl(this.requestedUrl) }
          : {}),
        ...(document
          ? {
              document: {
                readyState: document.readyState,
                hasRoot: document.hasRoot,
                hasBody: document.hasBody,
                contentType: document.contentType,
              },
            }
          : {}),
        ...(dialog ? { dialog } : {}),
        ...(code ? { code } : {}),
        ...(detail ? { detail: redactBrowserText(detail).slice(0, 240) } : {}),
        nextAction:
          outcome === "ready"
            ? "none"
            : outcome === "blocked_dialog"
              ? "resolve_dialog"
              : outcome === "loading"
                ? "wait"
                : "inspect",
      },
    }
  }

  failure(
    error: unknown,
    defaultCode = "browser_observation_unavailable",
  ): BrowserOperationError {
    if (this.dialog())
      return new BrowserOperationError(
        this.receipt("blocked_dialog", "browser_dialog_pending"),
      )
    if (this.crashed)
      return new BrowserOperationError(this.receipt("failed", "target_crashed"))
    if (error instanceof BrowserOperationError) return error
    const detail =
      error instanceof Error ? error.message : "browser observation failed"
    return new BrowserOperationError(
      this.receipt(
        this.crashed ? "failed" : "unknown",
        this.crashed
          ? "target_crashed"
          : contextChanged(error)
            ? "execution_context_changed"
            : defaultCode,
        detail,
      ),
    )
  }

  async call(
    method: string,
    params: Record<string, unknown> | undefined,
    deadline: number,
  ): Promise<unknown> {
    if (this.crashed)
      throw new BrowserOperationError(this.receipt("failed", "target_crashed"))
    if (this.dialog())
      throw new BrowserOperationError(
        this.receipt("blocked_dialog", "browser_dialog_pending"),
      )
    if (deadline <= Date.now())
      throw new BrowserOperationError(
        this.receipt("unknown", "observation_deadline"),
      )
    const result = this.socket
      .call(method, params, {
        timeoutMs: deadline - Date.now(),
        ...(this.frameTarget?.sessionId
          ? { sessionId: this.frameTarget.sessionId }
          : {}),
      })
      .then(
        (value) => ({ ok: true as const, value }),
        (error) => ({ ok: false as const, error }),
      )
    let timer: ReturnType<typeof setTimeout> | undefined
    let check = () => {}
    const dialog = new Promise<{ ok: false; error: BrowserOperationError }>(
      (resolve) => {
        check = () => {
          clearTimeout(timer)
          if (this.crashed)
            return resolve({
              ok: false,
              error: new BrowserOperationError(
                this.receipt("failed", "target_crashed"),
              ),
            })
          if (this.dialog())
            return resolve({
              ok: false,
              error: new BrowserOperationError(
                this.receipt("blocked_dialog", "browser_dialog_pending"),
              ),
            })
          if (Date.now() >= deadline)
            return resolve({
              ok: false,
              error: new BrowserOperationError(
                this.receipt("unknown", "observation_deadline"),
              ),
            })
          timer = setTimeout(check, Math.min(50, deadline - Date.now()))
        }
        this.dialogWaiters.add(check)
        timer = setTimeout(check, Math.min(50, deadline - Date.now()))
      },
    )
    try {
      const settled = await Promise.race([result, dialog])
      if (this.dialog())
        throw new BrowserOperationError(
          this.receipt("blocked_dialog", "browser_dialog_pending"),
        )
      if (!settled.ok) throw settled.error
      return settled.value
    } finally {
      clearTimeout(timer)
      this.dialogWaiters.delete(check)
    }
  }

  async initialize(deadline: number) {
    if (this.initialized) return
    await this.call("Page.enable", undefined, deadline)
    if (this.frameTarget) {
      await this.call("Inspector.enable", undefined, deadline).catch(
        () => undefined,
      )
    } else {
      await this.call("Inspector.enable", undefined, deadline)
    }
    await this.call("Runtime.enable", undefined, deadline)
    await this.call(
      "Page.setLifecycleEventsEnabled",
      { enabled: true },
      deadline,
    )
    await this.refreshFrame(deadline)
    this.initialized = true
  }

  /**
   * Returns live evaluation target options (`sessionId` / `contextId`).
   * For same-process child frames, fails closed if the child frame has no
   * default execution context so execution can never leak into the main frame.
   */
  evalTargetOptions(): { sessionId?: string; contextId?: number } | undefined {
    if (!this.frameTarget) return undefined
    if (this.frameTarget.sessionId) {
      return { sessionId: this.frameTarget.sessionId }
    }
    const ctx = this.frame ? this.contexts.get(this.frame.id) : undefined
    if (!ctx) {
      throw new Error(
        `child iframe execution context unavailable for frame ${this.frameTarget.frameId}`,
      )
    }
    return { contextId: ctx.id }
  }

  private async requireChildContext(
    deadline: number,
  ): Promise<Record<string, unknown>> {
    if (!this.frameTarget || this.frameTarget.sessionId) return {}
    const waitUntil = Math.min(deadline, Date.now() + 1000)
    for (;;) {
      const ctx = this.context()
      if (Object.keys(ctx).length > 0) return ctx
      if (Date.now() >= waitUntil) {
        throw new BrowserOperationError(
          this.receipt("unknown", "child_frame_context_unavailable"),
        )
      }
      await Bun.sleep(25)
    }
  }

  private async refreshFrame(deadline: number) {
    const tree = (await this.call(
      "Page.getFrameTree",
      undefined,
      deadline,
    )) as { frameTree?: FrameTreeNode }
    if (this.frameTarget && !this.frameTarget.sessionId) {
      const child = findFrameInTree(tree.frameTree, this.frameTarget.frameId)
      if (child) this.setFrame(child)
    } else {
      this.setFrame(tree.frameTree?.frame)
    }
  }

  private context() {
    const context = this.frame ? this.contexts.get(this.frame.id) : undefined
    return context?.uniqueId
      ? { uniqueContextId: context.uniqueId }
      : context
        ? { contextId: context.id }
        : {}
  }

  async read(
    probe: string,
    deadline: number,
    options: {
      wait?: boolean
      frameId?: string
      loaderId?: string
      changedFrom?: string
      sameDocumentUrl?: string
      withinDocument?: number
    } = {},
  ): Promise<Sample> {
    while (Date.now() < deadline) {
      try {
        await this.refreshFrame(deadline)
        const matches =
          this.frame &&
          (!options.loaderId || this.frame.loaderId === options.loaderId) &&
          (!options.frameId || this.frame.id === options.frameId) &&
          (!options.changedFrom ||
            this.frame.loaderId !== options.changedFrom) &&
          (!(options.loaderId || options.changedFrom) ||
            this.loaded.has(`${this.frame.id}:${this.frame.loaderId}`)) &&
          (!options.sameDocumentUrl ||
            this.frame.url === options.sameDocumentUrl ||
            this.withinDocument > (options.withinDocument ?? 0))
        if (!matches) {
          await Bun.sleep(75)
          continue
        }
        const loader = this.frame?.loaderId
        const evalParams: Record<string, unknown> = {
          expression: readExpression(probe),
          returnByValue: true,
        }
        if (this.frameTarget && !this.frameTarget.sessionId) {
          const ctx = this.context()
          if (Object.keys(ctx).length === 0) {
            await Bun.sleep(50)
            continue
          }
          Object.assign(evalParams, ctx)
        }
        const result = (await this.call(
          "Runtime.evaluate",
          evalParams,
          deadline,
        )) as RuntimeResult
        if (result.exceptionDetails)
          throw new Error(
            result.exceptionDetails.exception?.description ??
              result.exceptionDetails.text ??
              "built-in page inspection failed",
          )
        if (loader !== this.frame?.loaderId) continue
        const sampled = result.result?.value as Sample | undefined
        if (
          !sampled?.observation ||
          typeof sampled.observation.url !== "string"
        )
          throw new Error("page observation unavailable")
        this.sample = { ...sampled, observedAt: Date.now() }
        const ready = documentReadable(sampled.observation)
        if (ready || !options.wait) return this.sample
      } catch (error) {
        if (error instanceof BrowserOperationError) throw error
        if (!contextChanged(error)) throw error
        // A known built-in read can re-resolve after navigation. No authored
        // eval/action enters this loop.
      }
      await Bun.sleep(75)
    }
    throw new BrowserOperationError(this.receipt("loading", "document_loading"))
  }

  async navigate(
    url: string,
    probe: string,
    deadline: number,
  ): Promise<PageReceipt> {
    this.requestedUrl = url
    try {
      await this.initialize(deadline)
      const sequence = this.withinDocument
      this.dispatch = "unknown"
      const result = (await this.call("Page.navigate", { url }, deadline)) as {
        frameId?: string
        loaderId?: string
        errorText?: string
        isDownload?: boolean
      }
      this.dispatch = "acknowledged"
      if (result.errorText || result.isDownload)
        return this.receipt(
          "failed",
          result.isDownload ? "navigation_download" : "navigation_failed",
          result.errorText,
        )
      await this.read(probe, deadline, {
        wait: true,
        frameId: result.frameId,
        loaderId: result.loaderId,
        ...(!result.loaderId
          ? { sameDocumentUrl: new URL(url).href, withinDocument: sequence }
          : {}),
      })
      return this.receipt("ready")
    } catch (error) {
      return this.failure(error).receipt
    }
  }

  async reload(
    probe: string,
    deadline: number,
    fresh = false,
  ): Promise<PageReceipt> {
    try {
      await this.initialize(deadline)
      const previous = this.frame?.loaderId
      this.dispatch = "unknown"
      if (this.frameTarget) {
        // Chromium Page.reload is top-level only; reload child frames via
        // location.reload() inside the target frame context (fail closed if
        // same-process child context is missing — never reload the parent!).
        const childCtx = await this.requireChildContext(deadline)
        await this.call(
          "Runtime.evaluate",
          {
            expression: "location.reload()",
            returnByValue: true,
            ...childCtx,
          },
          deadline,
        )
      } else {
        await this.call("Page.reload", { ignoreCache: fresh }, deadline)
      }
      this.dispatch = "acknowledged"
      await this.read(probe, deadline, { wait: true, changedFrom: previous })
      return this.receipt("ready")
    } catch (error) {
      return this.failure(error).receipt
    }
  }

  async evalOnce(expression: string, deadline: number): Promise<unknown> {
    await this.initialize(deadline)
    this.dispatch = "unknown"
    try {
      const ctxParams =
        this.frameTarget && !this.frameTarget.sessionId
          ? await this.requireChildContext(deadline)
          : this.context()
      const result = (await this.call(
        "Runtime.evaluate",
        {
          expression,
          returnByValue: true,
          awaitPromise: true,
          ...ctxParams,
        },
        deadline,
      )) as RuntimeResult
      this.dispatch = "acknowledged"
      if (result.exceptionDetails)
        throw new Error(
          result.exceptionDetails.exception?.description ??
            result.exceptionDetails.text ??
            "page script failed",
        )
      return result.result?.value
    } catch (error) {
      throw this.failure(error, "eval_outcome_unverified")
    }
  }
}
