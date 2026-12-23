import { createHash } from "node:crypto"
import type { Db } from "@open-bot/db"
import { teamMode } from "../team"
import { agentFilePath, workspaceFileResponse } from "../workspace-file"
import { workspaceImagePath, workspaceImageResponse } from "../workspace-image"
import {
  workspaceModel3dPath,
  workspaceModel3dResponse,
} from "../workspace-model3d"
import { workspaceVideoPath, workspaceVideoResponse } from "../workspace-video"
import type { desktopCoordinator } from "./coordinator"
import { exportLimit, exportRoot } from "./export-reader"
import { unavailable } from "./protocol"
import type { desktopRoutes } from "./routes"

type Stream = Awaited<ReturnType<ReturnType<typeof desktopRoutes>["open"]>>
type Kind = "file" | "image" | "video" | "model3d"

// The operator pins the exact bytes independently of both the URL and node.
export type FileApproval = (request: {
  owner: string
  generation: string
  revision: number
  tokenHash: string
  kind: Kind
  path: string
}) => string | null

function exportName(path: string) {
  if (
    !path.startsWith(exportRoot) ||
    path.includes("%") ||
    agentFilePath(path) !== path
  )
    return null
  const relative = path.slice(exportRoot.length)
  if (!relative || relative.split("/").some((part) => part.startsWith(".")))
    return null
  return relative
}

export async function readExport(
  stream: Stream,
  relative: string,
  signal: AbortSignal,
  current: () => boolean,
  expectedBytes?: number,
) {
  if (
    !relative ||
    exportName(exportRoot + relative) !== relative ||
    signal.aborted ||
    !current()
  )
    throw unavailable()
  await stream.write(Buffer.from(`${relative}\n`))
  // SSH can split the four-byte length or combine it with arbitrary data.
  // Never release a prefix, an oversized body or a failed exit to the caller.
  const header = Buffer.alloc(4)
  let offset = 0
  let body: Buffer | undefined
  for (;;) {
    let bytes = await stream.read()
    if (signal.aborted || !current()) throw unavailable()
    if (!bytes) break
    if (!body) {
      const size = Math.min(bytes.length, header.length - offset)
      header.set(bytes.subarray(0, size), offset)
      offset += size
      if (offset < header.length) continue
      const length = header.readUInt32BE()
      if (
        !length ||
        length > exportLimit ||
        (expectedBytes !== undefined && length !== expectedBytes)
      )
        throw unavailable()
      body = Buffer.alloc(length)
      offset = 0
      bytes = bytes.subarray(size)
    }
    if (bytes.length > body.length - offset) throw unavailable()
    body.set(bytes, offset)
    offset += bytes.length
  }
  if (!body || offset !== body.length) throw unavailable()
  return body
}

function requestedFile(req: Request, url: URL, port: number) {
  const host = `127.0.0.1:${port}`
  const site = req.headers.get("sec-fetch-site")
  if (
    !port ||
    req.headers.get("host") !== host ||
    req.method !== "GET" ||
    req.headers.has("authorization") ||
    req.headers.has("upgrade") ||
    (req.headers.has("origin") &&
      req.headers.get("origin") !== `http://${host}`) ||
    (site && site !== "same-origin" && site !== "none") ||
    [...req.headers.keys()].some((name) => name.startsWith("x-open-bot-")) ||
    url.searchParams.size !== 1
  )
    return null
  const path = url.searchParams.get("path")
  if (!path || path.includes("\uFFFD")) return null
  const relative = exportName(path)
  if (!relative) return null
  const kind = url.pathname.slice("/api/workspace/".length)
  if (
    kind === "file" ||
    (kind === "image" && workspaceImagePath(path) === path) ||
    (kind === "video" && workspaceVideoPath(path) === path) ||
    (kind === "model3d" && workspaceModel3dPath(path) === path)
  )
    return { kind, path, relative } as const
  return null
}

function render(kind: Kind, path: string, bytes: Buffer) {
  if (kind === "image") return workspaceImageResponse(bytes)
  if (kind === "video") return workspaceVideoResponse(bytes)
  if (kind === "model3d") return workspaceModel3dResponse(bytes)
  return workspaceFileResponse(path, bytes)
}

export function filePilot(
  db: Db,
  coordinator: Pick<ReturnType<typeof desktopCoordinator>, "file" | "status">,
  select: (owner: string) => string | null,
  approved: FileApproval,
) {
  let active = 0
  async function serve(
    req: Request,
    url: URL,
    tokenHash: string,
    port: number,
    holdOpen: () => void,
  ) {
    const deny = (status = 403) =>
      Response.json(
        { error: "File unavailable" },
        { status, headers: { "cache-control": "no-store" } },
      )
    try {
      const file = requestedFile(req, url, port)
      if (!file) return deny()
      const login = tokenHash && db.sessionByHash(tokenHash)
      if (!login || login.expiresAt <= Date.now()) return deny(401)
      const owner = login.userId
      const generation = select(owner)
      if (!generation) return deny(503)
      const target = { owner, generation }
      const row = db.placement.activeByGeneration(generation)
      if (
        !row ||
        row.owner !== owner ||
        coordinator.status(target).phase !== "running"
      )
        return deny(503)
      const { revision } = row
      const { kind, path, relative } = file
      const signal = AbortSignal.any([req.signal, AbortSignal.timeout(30000)])
      const permission = () => {
        const session = db.sessionByHash(tokenHash)
        const user = db.userById(owner)
        if (
          signal.aborted ||
          session?.id !== login.id ||
          session.userId !== owner ||
          session.expiresAt <= Date.now() ||
          !user ||
          user.disabled ||
          user.mustChangePassword ||
          teamMode(db) !== "personal" ||
          select(owner) !== generation ||
          db.placement.activeByGeneration(target.generation)?.revision !==
            revision ||
          coordinator.status(target).phase !== "running"
        )
          return null
        return approved({ ...target, revision, tokenHash, kind, path })
      }
      const digest = permission()
      if (typeof digest !== "string" || !/^[0-9a-f]{64}$/.test(digest))
        return deny()
      const current = () => permission() === digest
      if (active >= 2) return deny(503)
      active++
      try {
        holdOpen()
        const bytes = await coordinator.file(target, current, signal, relative)
        if (
          !current() ||
          createHash("sha256").update(bytes).digest("hex") !== digest
        )
          return deny(404)
        const response = render(kind, path, bytes)
        if (!response || !current()) return deny(404)
        response.headers.set("cross-origin-resource-policy", "same-origin")
        return response
      } finally {
        active--
      }
    } catch {
      return deny(502)
    }
  }
  return {
    serve,
    handles: (path: string) =>
      path === "/api/workspace" || path.startsWith("/api/workspace/"),
  }
}
