import { lstatSync } from "node:fs"
import { dirname, join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import type { Db } from "@open-bot/db"
import { PROJECT_VOLUME_PREFIX } from "../../../../packages/team-projects"
import { readBoundedBytes } from "../body-limit"
import { getTeamConfig } from "../team"
import {
  buildPrincipal,
  type GatewayContext,
  gatewayLs,
  gatewayRead,
  gatewaySearch,
  gatewayWrite,
} from "../viking-gateway"
import { projectAccountId, projectVirtualRoot } from "../viking-projects"
import {
  SHARED_VIKING_ROOT_KEY_SETTING,
  type SharedVikingUpstream,
} from "../viking-target"
import { type Assignment, unavailable } from "./protocol"
import type { teamFiles } from "./team-files"

export type TeamNotes = {
  read(projectId: string, name: string): Promise<string>
  create(projectId: string, name: string, text: string): Promise<void>
}

type DashboardBinding = {
  signal: AbortSignal
  owner: string
  sessionTokenHash: string
  projects: () => {
    id: string
    slug: string
    readOnly: boolean
    files?: string[]
  }[]
  file?: (id: string, name: string, signal: AbortSignal) => Promise<string>
  discover?: (
    id: string,
    query: string,
    signal: AbortSignal,
  ) => Promise<string[]>
  perform: (
    id: string,
    name: string,
    signal: AbortSignal,
    text?: string,
  ) => Promise<string>
}

// Browser registration uses the very same authority as ready(). Never
// accept a separately supplied login hash, owner, project list or endpoint.
const bindings = new WeakMap<
  TeamNotes,
  { db: Db; upstream: SharedVikingUpstream; access: DashboardBinding }
>()
export function teamNoteBinding(notes: TeamNotes, first: TeamNotes) {
  const binding = bindings.get(notes)
  const anchor = bindings.get(first)
  if (
    !binding ||
    !anchor ||
    binding.db !== anchor.db ||
    !isDeepStrictEqual(binding.upstream, anchor.upstream)
  )
    throw unavailable()
  return binding.access
}

function checkController(db: Db) {
  const path = db.currentFile()
  if (
    path &&
    lstatSync(join(dirname(path), ".standby-hold"), { throwIfNoEntry: false })
  )
    throw unavailable()
}

export type MemoryApproval = {
  discoverNotes?: boolean
  sessionTokenHash: string
  // Control owns the approved service identity. Nothing here goes over SSH.
  upstream: () => SharedVikingUpstream | null
  ready: (notes: TeamNotes) => void | Promise<void>
}

function approvedService(approval: MemoryApproval) {
  try {
    const service = structuredClone(approval.upstream())
    if (service) return service
  } catch {
    // Keep service configuration and credentials out of operator errors.
  }
  throw unavailable()
}

// This pilot only accepts the trusted gateway on an independently reviewed
// service. Never discover a replacement from a request or follow redirects.
export function teamNotes(
  db: Db,
  row: Assignment,
  approval: MemoryApproval,
  active: () => boolean,
  signal: AbortSignal,
  files?: ReturnType<typeof teamFiles>,
): TeamNotes {
  const { sessionTokenHash } = approval
  const upstream = approvedService(approval)
  const session = db.sessionByHash(sessionTokenHash)
  if (
    !session ||
    session.userId !== row.owner ||
    session.expiresAt <= Date.now() ||
    !upstream.rootKey ||
    !["external", "managed"].includes(upstream.deployment) ||
    upstream.authMode !== "trusted" ||
    row.teamStorage?.memoryMode !== upstream.deployment
  )
    throw unavailable()
  const endpoint = URL.parse(upstream.baseUrl)
  if (
    !endpoint ||
    !["http:", "https:"].includes(endpoint.protocol) ||
    endpoint.origin !== upstream.baseUrl
  )
    throw unavailable()

  const mounts = row.teamStorage.projects
  const authorize = (dashboard: boolean) => {
    if (dashboard) checkController(db)
    const { mode, sharedViking: config } = getTeamConfig(db)
    const user = db.userById(row.owner)
    if (
      !user ||
      user.disabled ||
      user.mustChangePassword ||
      session.userId !== row.owner ||
      session.expiresAt <= Date.now() ||
      !isDeepStrictEqual(session, db.sessionByHash(sessionTokenHash)) ||
      mode !== "team" ||
      !config.enabled ||
      config.deployment !== upstream.deployment ||
      !isDeepStrictEqual(approval.upstream(), upstream) ||
      (config.deployment === "external"
        ? config.externalUrl?.replace(/\/+$/, "") !== upstream.baseUrl ||
          config.externalRootKey !== upstream.rootKey ||
          config.externalAuthMode !== upstream.authMode
        : db.getSetting(SHARED_VIKING_ROOT_KEY_SETTING) !== upstream.rootKey) ||
      signal.aborted
    )
      throw unavailable()
    const principal = buildPrincipal(db, user)
    const projects = mounts.map(({ projectId, volume, readOnly }) => {
      const slug = volume.slice(PROJECT_VOLUME_PREFIX.length)
      const access = principal.projects.get(slug)
      if (
        !access ||
        access.project.id !== projectId ||
        access.project.accountId !== projectAccountId(slug) ||
        access.canWrite !== !readOnly
      )
        throw unavailable()
      const names = files?.names(projectId)
      return {
        id: projectId,
        slug,
        readOnly,
        ...(names?.length ? { files: names } : {}),
      }
    })
    if (
      !projects.length ||
      !active() ||
      signal.aborted ||
      session.expiresAt <= Date.now()
    )
      throw unavailable()
    return { user, principal, projects }
  }

  async function projectRequest<T>(
    projectId: string,
    operation: AbortSignal | null,
    send: (ctx: GatewayContext, root: string, readOnly: boolean) => Promise<T>,
  ) {
    try {
      const mount = mounts.find((p) => p.projectId === projectId)
      if (!mount) throw unavailable()
      const slug = mount.volume.slice(PROJECT_VOLUME_PREFIX.length)
      const end = performance.now() + 15000
      const deadline = AbortSignal.any([
        signal,
        operation ?? signal,
        AbortSignal.timeout(15000),
      ])
      const current = () => {
        if (deadline.aborted || performance.now() >= end) throw unavailable()
        const grant = authorize(operation !== null)
        if (deadline.aborted || performance.now() >= end) throw unavailable()
        return grant
      }
      // The gateway also provisions account identities. Fence each request,
      // including requests after that asynchronous bootstrap, and bound replies.
      const fetchImpl = Object.assign(
        async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
          current()
          const res = await fetch(url, {
            ...init,
            redirect: "error",
            signal: deadline,
          })
          if (Number(res.headers.get("content-length")) > 65536) {
            await res.body?.cancel()
            throw unavailable()
          }
          const bytes = await readBoundedBytes(
            res,
            65536,
            undefined,
            undefined,
            deadline,
          )
          current()
          return new Response(
            new TextDecoder("utf-8", { fatal: true }).decode(bytes),
            { status: res.status },
          )
        },
        { preconnect: fetch.preconnect },
      )
      const ctx = { db, ...current(), upstream, fetchImpl, publicBaseUrl: "" }
      const result = await send(ctx, projectVirtualRoot(slug), mount.readOnly)
      current()
      return result
    } catch {
      throw unavailable()
    }
  }
  function unwrap(result: { status: number; body: unknown }) {
    const body = result.body as { status?: unknown; result?: unknown } | null
    if (
      result.status !== 200 ||
      body?.status !== "ok" ||
      !Object.hasOwn(body, "status") ||
      !Object.hasOwn(body, "result")
    )
      throw unavailable()
    return body.result
  }

  const note = async (
    projectId: string,
    name: string,
    operation: AbortSignal | null,
    content?: string,
  ) => {
    return projectRequest(projectId, operation, async (ctx, root, readOnly) => {
      if (
        typeof name !== "string" ||
        !/^[a-z0-9][a-z0-9_-]{0,62}$/.test(name) ||
        (content !== undefined &&
          (readOnly ||
            typeof content !== "string" ||
            !content.trim() ||
            /\p{Surrogate}/u.test(content) ||
            Buffer.byteLength(content) > 8192 ||
            content.includes(upstream.rootKey)))
      )
        throw unavailable()
      const uri = `${root}/ob-team-note-${name}.md`
      const value = unwrap(
        content === undefined
          ? await gatewayRead(ctx, uri)
          : await gatewayWrite(ctx, uri, {
              content,
              mode: "create",
              wait: true,
            }),
      )
      if (content !== undefined) {
        const receipt = value
        if (
          !receipt ||
          typeof receipt !== "object" ||
          !Object.hasOwn(receipt, "uri") ||
          !("uri" in receipt) ||
          receipt.uri !== uri
        )
          throw unavailable()
        return ""
      }
      if (
        typeof value !== "string" ||
        /\p{Surrogate}/u.test(value) ||
        Buffer.byteLength(value) > 8192 ||
        value.includes(upstream.rootKey)
      )
        throw unavailable()
      return value
    })
  }

  function discover(projectId: string, query: string, operation: AbortSignal) {
    return projectRequest(projectId, operation, async (ctx, root) => {
      if (
        typeof query !== "string" ||
        query.trim() !== query ||
        Buffer.byteLength(query) > 256 ||
        /[\p{Cc}\p{Zl}\p{Zp}\p{Surrogate}]/u.test(query) ||
        query.includes(upstream.rootKey)
      )
        throw unavailable()
      const result = unwrap(
        query
          ? await gatewaySearch(ctx, "/api/v1/search/find", {
              query,
              target_uri: root,
              limit: 32,
            })
          : await gatewayLs(ctx, root, new URLSearchParams({ limit: "100" })),
      )
      let entries = result
      if (query) {
        if (
          !result ||
          typeof result !== "object" ||
          !Object.hasOwn(result, "resources") ||
          !("resources" in result)
        )
          throw unavailable()
        entries = result.resources
      }
      if (!Array.isArray(entries)) throw unavailable()
      // Only project-root note names reach the browser. Never relay an
      // upstream URI, abstract, unrelated file, skill or personal memory.
      const names = new Set<string>()
      const prefix = `${root}/ob-team-note-`
      for (const entry of entries) {
        if (
          !entry ||
          typeof entry !== "object" ||
          !Object.hasOwn(entry, "uri") ||
          typeof entry.uri !== "string" ||
          !entry.uri.startsWith(prefix) ||
          (entry.context_type !== undefined &&
            entry.context_type !== "resource") ||
          (query && entry.level !== undefined && entry.level !== 2) ||
          entry.isDir ||
          entry.is_dir
        )
          continue
        const match = /^([a-z0-9][a-z0-9_-]{0,62})\.md$/.exec(
          entry.uri.slice(prefix.length),
        )
        if (match && !match[1].includes(upstream.rootKey)) names.add(match[1])
        if (names.size === 32) break
      }
      return query ? [...names] : [...names].sort()
    })
  }
  const notes: TeamNotes = {
    read: (projectId, name) => note(projectId, name, null),
    async create(projectId, name, text) {
      if (typeof text !== "string") throw unavailable()
      await note(projectId, name, null, text)
    },
  }
  bindings.set(notes, {
    db,
    upstream,
    access: Object.freeze({
      signal,
      owner: row.owner,
      sessionTokenHash,
      projects: () => authorize(true).projects,
      perform: note,
      ...(files
        ? {
            file: (id: string, name: string, operation: AbortSignal) =>
              files.read(id, name, operation, () => {
                if (!authorize(true).projects.some((p) => p.id === id))
                  throw unavailable()
              }),
          }
        : {}),
      ...(approval.discoverNotes === true ? { discover } : {}),
    }),
  })
  return notes
}
