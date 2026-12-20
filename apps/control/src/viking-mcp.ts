import type { Db } from "@open-bot/db"
import { LARGE_ROUTE_BODY_MAX } from "./body-limit"
import { randomToken } from "./passwords"
import {
  authenticateGateway,
  type GatewayContext,
  type GatewayOptions,
  type GatewaySearchHit,
  type GatewaySearchResult,
  gatewayAddResource,
  gatewayCancelWatch,
  gatewayDelete,
  gatewayGrepOrGlob,
  gatewayListWatches,
  gatewayLs,
  gatewayRead,
  gatewayRecall,
  gatewayRemember,
  gatewaySearch,
  gatewayTree,
  gatewayWrite,
  issueGatewayUploadToken,
  resolveResourceWriteTarget,
} from "./viking-gateway"
import {
  projectVirtualRoot,
  resolveUserProjectRef,
  threadProjectSource,
} from "./viking-projects"

const PROTOCOL_VERSION = "2025-06-18"
// What the temp_upload route accepts (body-limit.ts), as the agent reads it.
export const UPLOAD_LIMIT_LABEL = `${LARGE_ROUTE_BODY_MAX / (1024 * 1024)} MiB`

const REMOTE_SOURCE_RE = /^(?:https?:\/\/|git@|ssh:\/\/|git:\/\/)/i
const TEMP_FILE_ID_RE = /^[a-f0-9-]{8,64}$/i

type JsonRpcRequest = {
  jsonrpc?: string
  id?: string | number | null
  method?: string
  params?: Record<string, unknown>
}

const MCP_TOOLS = [
  {
    name: "find",
    description:
      "Fast semantic retrieval across personal memory, company resources, and accessible projects.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        target_uri: { type: "string", default: "" },
        limit: { type: "integer", default: 10 },
        min_score: { type: "number", default: 0.35 },
        level: { type: "array", items: { type: "integer" } },
        context_type: { type: "array", items: { type: "string" } },
        read_content: { type: "boolean", default: false },
      },
      required: ["query"],
    },
  },
  {
    name: "search",
    description:
      "Deep semantic retrieval across personal memory, company resources, and accessible projects.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        target_uri: { type: "string", default: "" },
        session_id: { type: "string" },
        limit: { type: "integer", default: 10 },
        min_score: { type: "number" },
        level: { type: "array", items: { type: "integer" } },
        context_type: { type: "array", items: { type: "string" } },
        mode: { type: "string", enum: ["list", "context"], default: "list" },
        read_content: { type: "boolean", default: false },
      },
      required: ["query"],
    },
  },
  {
    name: "recall",
    description:
      "Type-quota personal memory recall with optional company project context.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        project: {
          type: "string",
          description:
            "Optional company project slug or id to bias shared project recall.",
        },
        session_id: {
          type: "string",
          description:
            "Optional thread session id whose bound or folder-inherited project biases recall.",
        },
        max_chars: { type: "integer" },
        min_score: { type: "number" },
        peer_scope: { type: "string", enum: ["actor", "all"], default: "all" },
      },
      required: ["query"],
    },
  },
  {
    name: "read",
    description:
      "Read one or more viking:// file URIs across personal, company, and accessible project namespaces.",
    inputSchema: {
      type: "object",
      properties: {
        uris: {
          oneOf: [
            { type: "string" },
            { type: "array", items: { type: "string" } },
          ],
        },
        offset: { type: "integer", default: 0 },
        limit: { type: "integer", default: -1 },
      },
      required: ["uris"],
    },
  },
  {
    name: "list",
    description:
      "List entries under a viking:// directory URI (use viking://resources/projects to list accessible projects).",
    inputSchema: {
      type: "object",
      properties: {
        uri: { type: "string" },
        recursive: { type: "boolean", default: false },
        offset: { type: "integer", default: 0 },
        limit: { type: "integer" },
        sort_by: { type: "string", enum: ["name", "mtime"] },
        sort_order: { type: "string", enum: ["asc", "desc"], default: "asc" },
      },
      required: ["uri"],
    },
  },
  {
    name: "tree",
    description: "Show a recursive directory tree under a viking:// URI.",
    inputSchema: {
      type: "object",
      properties: {
        uri: { type: "string", default: "viking://" },
        level_limit: { type: "integer", default: 3 },
        node_limit: { type: "integer", default: 1000 },
        include_abstract: { type: "boolean", default: false },
        offset: { type: "integer", default: 0 },
        limit: { type: "integer" },
      },
    },
  },
  {
    name: "grep",
    description: "Search content in viking:// files using regex patterns.",
    inputSchema: {
      type: "object",
      properties: {
        uri: { type: "string" },
        pattern: {
          oneOf: [
            { type: "string" },
            { type: "array", items: { type: "string" } },
          ],
        },
        case_insensitive: { type: "boolean", default: false },
        node_limit: { type: "integer", default: 10 },
      },
      required: ["uri", "pattern"],
    },
  },
  {
    name: "glob",
    description: "Find viking:// files matching a glob pattern.",
    inputSchema: {
      type: "object",
      properties: {
        uri: { type: "string", default: "viking://" },
        pattern: { type: "string" },
        node_limit: { type: "integer", default: 100 },
      },
      required: ["pattern"],
    },
  },
  {
    name: "write",
    description:
      "Write text to a writable viking:// file (personal, company if permitted, or an editor/admin project).",
    inputSchema: {
      type: "object",
      properties: {
        uri: { type: "string" },
        content: { type: "string" },
        mode: {
          type: "string",
          enum: ["replace", "append", "create"],
          default: "replace",
        },
        wait: { type: "boolean", default: false },
      },
      required: ["uri", "content"],
    },
  },
  {
    name: "edit",
    description:
      "Replace an exact string in an existing writable viking:// file.",
    inputSchema: {
      type: "object",
      properties: {
        uri: { type: "string" },
        old_string: { type: "string" },
        new_string: { type: "string" },
        replace_all: { type: "boolean", default: false },
        wait: { type: "boolean", default: false },
      },
      required: ["uri", "old_string", "new_string"],
    },
  },
  {
    name: "remember",
    description:
      "Store information into long-term memory. Omit project to save privately to your personal memory; pass project=<slug> to save shared project memory for teammates.",
    inputSchema: {
      type: "object",
      properties: {
        messages: {
          type: "array",
          items: {
            type: "object",
            properties: {
              role: { type: "string", enum: ["user", "assistant"] },
              content: { type: "string" },
            },
            required: ["role", "content"],
          },
        },
        project: {
          type: "string",
          description:
            "Optional company project slug to record shared project memory under viking://resources/projects/<slug>/memories/.",
        },
      },
      required: ["messages"],
    },
  },
  {
    name: "add_resource",
    description:
      "Add a remote URL or local file resource to personal, company, or project space. " +
      'A remote http(s) URL is fetched server-side. A local file `path` (without `add_type`) answers an upload URL: POST the file bytes there (multipart, field "file") and the file is ingested automatically, with no second call; the limit for the entire multipart request is ' +
      UPLOAD_LIMIT_LABEL +
      ". " +
      "A directory cannot be uploaded: archive it first (tar czf) and upload the archive, or add the files one by one. " +
      "`add_type` (git, local, url) is only for Connector sources and is refused when the Connector integration is disabled: for a repository, clone it locally, archive it and upload the archive.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", default: "" },
        temp_file_id: { type: "string", default: "" },
        add_type: { type: "string", default: "" },
        description: { type: "string", default: "" },
        watch_interval: { type: "number", default: 0 },
        processing_mode: {
          type: "string",
          enum: ["semantic_and_vectors", "vectors_only"],
          default: "semantic_and_vectors",
        },
        to: { type: "string", default: "" },
        parent: { type: "string", default: "" },
        tags: { type: "array", items: { type: "string" } },
        tag_mode: { type: "string", default: "replace" },
        args: { type: "object" },
      },
    },
  },
  {
    name: "forget",
    description:
      "Permanently delete a viking:// URI (requires delete permission).",
    inputSchema: {
      type: "object",
      properties: {
        uri: { type: "string" },
        recursive: { type: "boolean", default: false },
      },
      required: ["uri"],
    },
  },
  {
    name: "list_watches",
    description: "List resource watch tasks visible across accessible spaces.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "cancel_watch",
    description: "Cancel a watch task by its target URI.",
    inputSchema: {
      type: "object",
      properties: { to_uri: { type: "string" } },
      required: ["to_uri"],
    },
  },
  {
    name: "list_projects",
    description:
      "List company projects you can access, along with your role and root viking:// URI.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "select_project",
    description:
      'Focus a thread on a company project memory when the conversation refers to that project, or pass project="none" to clear the thread binding.',
    inputSchema: {
      type: "object",
      properties: {
        session_id: {
          type: "string",
          description: "The current thread's session id.",
        },
        project: {
          type: "string",
          description:
            'Company project slug or id to bind, or "none" (or empty) to clear the thread binding.',
        },
      },
      required: ["session_id"],
    },
  },
  {
    name: "health",
    description: "Check whether the shared OpenViking server is healthy.",
    inputSchema: { type: "object", properties: {} },
  },
] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

function unwrap(body: unknown): unknown {
  return isRecord(body) && "result" in body ? body.result : body
}

function errorText(body: unknown, fallback: string): string {
  if (isRecord(body)) {
    if (typeof body.error === "string") return body.error
    if (isRecord(body.error) && typeof body.error.message === "string") {
      return body.error.message
    }
    if (typeof body.detail === "string") return body.detail
  }
  return fallback
}

function formatSearchHits(body: unknown): string {
  const result = unwrap(body) as GatewaySearchResult | null
  if (!result || typeof result !== "object") return "No matching context found."
  const rows: { type: string; hit: GatewaySearchHit }[] = []
  for (const [type, list] of [
    ["memory", result.memories],
    ["resource", result.resources],
    ["skill", result.skills],
  ] as const) {
    if (!Array.isArray(list)) continue
    for (const hit of list) rows.push({ type, hit })
  }
  if (rows.length === 0) return "No matching context found."
  const lines = rows.map(({ type, hit }) => {
    const score = Math.round(Number(hit.score ?? 0) * 100)
    const abstract = String(
      hit.abstract ?? hit.overview ?? "(no abstract)",
    ).trim()
    return `- [${type} ${score}%] ${hit.uri}\n    ${abstract}`
  })
  const note = result.omitted_projects
    ? `\nNote: ${result.omitted_projects} additional project(s) omitted from untargeted search; pass target_uri="viking://resources/projects/<slug>" to search a specific project.`
    : ""
  return `Found ${rows.length} item(s):\n\n${lines.join("\n")}${note}\n\nUse the read tool to expand a URI.`
}

async function runTool(
  ctx: GatewayContext,
  name: string,
  args: Record<string, unknown>,
): Promise<{ text: string; isError?: boolean }> {
  if (name === "health") {
    try {
      const res = await ctx.fetchImpl(`${ctx.upstream.baseUrl}/health`, {
        signal: AbortSignal.timeout(8_000),
      })
      return res.ok
        ? { text: "OpenViking shared server is healthy." }
        : {
            text: `OpenViking health check failed (HTTP ${res.status}).`,
            isError: true,
          }
    } catch (error) {
      return {
        text: `OpenViking unreachable: ${error instanceof Error ? error.message : "network error"}`,
        isError: true,
      }
    }
  }

  if (name === "list_projects") {
    const entries = [...ctx.principal.projects.values()].sort((a, b) =>
      a.project.slug.localeCompare(b.project.slug),
    )
    if (entries.length === 0) {
      return { text: "No company projects assigned." }
    }
    const lines = entries.map((e) => {
      const flags = [e.canWrite ? e.role : "read-only"]
      if (e.project.archivedAt !== null) flags.push("archived")
      if (e.project.visibility === "company") flags.push("company-wide")
      return `- ${e.project.slug} (${e.project.name}) [${flags.join(", ")}] — ${projectVirtualRoot(e.project.slug)}/${e.project.description ? ` — ${e.project.description}` : ""}`
    })
    return { text: lines.join("\n") }
  }

  if (name === "select_project") {
    const sessionId =
      typeof args.session_id === "string" ? args.session_id.trim() : ""
    if (!sessionId) {
      return { text: "Error: session_id is required.", isError: true }
    }
    if (
      args.project !== undefined &&
      args.project !== null &&
      typeof args.project !== "string"
    ) {
      return {
        text: 'Error: project must be a string, "none", or omitted.',
        isError: true,
      }
    }
    const rawProject =
      typeof args.project === "string" ? args.project.trim() : ""
    if (!rawProject || rawProject === "none") {
      ctx.db.clearThreadVikingProject(ctx.user.id, sessionId)
      ctx.hub?.emit(ctx.user.id, { type: "threads.changed" })
      const fallback = threadProjectSource(ctx.db, ctx.user, sessionId)
      if (fallback) {
        return {
          text: `Cleared thread binding for ${sessionId}; active project is now inherited from its folder: "${fallback.access.project.name}" (${fallback.access.project.slug}, ${projectVirtualRoot(fallback.access.project.slug)}/).`,
        }
      }
      return { text: `Cleared active project for thread ${sessionId}.` }
    }
    const access = resolveUserProjectRef(ctx.db, ctx.user, rawProject)
    if (!access) {
      return {
        text: `Error: project not found or access denied: ${rawProject}`,
        isError: true,
      }
    }
    ctx.db.setThreadVikingProject(ctx.user.id, sessionId, access.project.id)
    ctx.hub?.emit(ctx.user.id, { type: "threads.changed" })
    const mode = access.canWrite ? access.role : "read-only"
    return {
      text: `Focused thread ${sessionId} on company project "${access.project.name}" (${access.project.slug}, ${projectVirtualRoot(access.project.slug)}/, access: ${mode}).`,
    }
  }

  if (name === "find" || name === "search") {
    const payload: Record<string, unknown> = {
      query: String(args.query ?? ""),
      target_uri: typeof args.target_uri === "string" ? args.target_uri : "",
      limit: typeof args.limit === "number" ? args.limit : 10,
      ...(typeof args.min_score === "number"
        ? { score_threshold: args.min_score }
        : {}),
      ...(Array.isArray(args.level) ? { level: args.level } : {}),
      ...(Array.isArray(args.context_type)
        ? { context_type: args.context_type }
        : {}),
      ...(typeof args.session_id === "string"
        ? { session_id: args.session_id }
        : {}),
    }
    const out = await gatewaySearch(
      ctx,
      name === "find" ? "/api/v1/search/find" : "/api/v1/search/search",
      payload,
    )
    if (out.status >= 400) {
      return {
        text: `Error: ${errorText(out.body, `HTTP ${out.status}`)}`,
        isError: true,
      }
    }
    const formatted = formatSearchHits(out.body)
    if (!args.read_content) return { text: formatted }
    const result = unwrap(out.body) as GatewaySearchResult | null
    const uris = [
      ...(result?.memories ?? []),
      ...(result?.resources ?? []),
      ...(result?.skills ?? []),
    ]
      .map((h) => h.uri)
      .filter((u): u is string => typeof u === "string" && u.length > 0)
      .slice(0, 5)
    if (uris.length === 0) return { text: formatted }
    const bodies = await Promise.all(
      uris.map(async (u) => {
        const r = await gatewayRead(ctx, u).catch(() => null)
        if (!r || r.status >= 400) return ""
        const content = unwrap(r.body)
        const text =
          typeof content === "string"
            ? content
            : isRecord(content) && typeof content.content === "string"
              ? content.content
              : ""
        return text ? `\n\n=== ${u} ===\n${text.slice(0, 4000)}` : ""
      }),
    )
    return { text: `${formatted}${bodies.join("")}` }
  }

  if (name === "recall") {
    if (
      args.project !== undefined &&
      args.project !== null &&
      typeof args.project !== "string"
    ) {
      return { text: "Error: project must be a string.", isError: true }
    }
    if (
      args.session_id !== undefined &&
      args.session_id !== null &&
      typeof args.session_id !== "string"
    ) {
      return { text: "Error: session_id must be a string.", isError: true }
    }
    let recallCtx = ctx
    const rawProject =
      typeof args.project === "string" ? args.project.trim() : ""
    const rawSession =
      typeof args.session_id === "string" ? args.session_id.trim() : ""
    if (rawProject) {
      const access = resolveUserProjectRef(ctx.db, ctx.user, rawProject)
      if (!access) {
        return {
          text: `Error: project not found or access denied: ${rawProject}`,
          isError: true,
        }
      }
      recallCtx = { ...ctx, activeProjectSlug: access.project.slug }
    }
    const out = await gatewayRecall(recallCtx, {
      query: String(args.query ?? ""),
      ...(rawSession ? { session_id: rawSession } : {}),
      ...(typeof args.max_chars === "number"
        ? { max_chars: args.max_chars }
        : {}),
      ...(typeof args.min_score === "number"
        ? { min_score: args.min_score }
        : {}),
      ...(typeof args.peer_scope === "string"
        ? { peer_scope: args.peer_scope }
        : {}),
      render: true,
    })
    if (out.status >= 400) {
      return {
        text: `Error: ${errorText(out.body, `HTTP ${out.status}`)}`,
        isError: true,
      }
    }
    const result = unwrap(out.body)
    const rendered =
      isRecord(result) && typeof result.rendered === "string"
        ? result.rendered.trim()
        : ""
    return { text: rendered || "No relevant memories found." }
  }

  if (name === "read") {
    const rawUris = args.uris
    const list = Array.isArray(rawUris)
      ? rawUris.map((u) => String(u))
      : typeof rawUris === "string"
        ? [rawUris]
        : []
    if (list.length === 0) {
      return { text: "Error: uris is required", isError: true }
    }
    const offset = typeof args.offset === "number" ? args.offset : undefined
    const limit = typeof args.limit === "number" ? args.limit : undefined
    const chunks = await Promise.all(
      list.map(async (uri) => {
        const out = await gatewayRead(ctx, uri, { offset, limit })
        if (out.status >= 400) {
          return `Error reading ${uri}: ${errorText(out.body, `HTTP ${out.status}`)}`
        }
        const content = unwrap(out.body)
        if (typeof content === "string" && content.trim()) return content
        if (isRecord(content) && typeof content.content === "string") {
          return content.content
        }
        return `(nothing found at ${uri})`
      }),
    )
    if (list.length === 1) return { text: chunks[0] ?? "" }
    return {
      text: list
        .map((uri, i) => `=== ${uri} ===\n${chunks[i] ?? ""}`)
        .join("\n\n"),
    }
  }

  if (name === "list") {
    const uri = String(args.uri ?? "viking://")
    const params = new URLSearchParams({ output: "original" })
    if (args.recursive) params.set("recursive", "true")
    if (typeof args.sort_by === "string") params.set("sort_by", args.sort_by)
    if (typeof args.sort_order === "string")
      params.set("sort_order", args.sort_order)
    const out = await gatewayLs(ctx, uri, params)
    if (out.status >= 400) {
      return {
        text: `Error: ${errorText(out.body, `HTTP ${out.status}`)}`,
        isError: true,
      }
    }
    const entries = unwrap(out.body)
    if (!Array.isArray(entries) || entries.length === 0) {
      return { text: `(no entries under ${uri})` }
    }
    const offset =
      typeof args.offset === "number" && args.offset > 0
        ? Math.floor(args.offset)
        : 0
    const limit =
      typeof args.limit === "number" && args.limit > 0
        ? Math.floor(args.limit)
        : entries.length
    const page = entries.slice(offset, offset + limit)
    if (page.length === 0) return { text: `(no entries under ${uri})` }
    const recursive = Boolean(args.recursive)
    const lines = page.map((e) => {
      const rec = isRecord(e) ? e : {}
      const isDir = Boolean(rec.isDir ?? rec.is_dir)
      const label =
        recursive && typeof rec.uri === "string" && rec.uri
          ? rec.uri
          : String(rec.name ?? rec.uri ?? "?")
      return `[${isDir ? "dir" : "file"}] ${label}`
    })
    return { text: lines.join("\n") }
  }

  if (name === "tree") {
    const uri = String(args.uri ?? "viking://")
    const params = new URLSearchParams()
    if (typeof args.level_limit === "number")
      params.set("level_limit", String(args.level_limit))
    if (typeof args.node_limit === "number")
      params.set("node_limit", String(args.node_limit))
    if (args.include_abstract) params.set("output", "agent")
    const out = await gatewayTree(ctx, uri, params)
    if (out.status >= 400) {
      return {
        text: `Error: ${errorText(out.body, `HTTP ${out.status}`)}`,
        isError: true,
      }
    }
    const raw = unwrap(out.body)
    if (Array.isArray(raw)) {
      const offset =
        typeof args.offset === "number" && args.offset > 0
          ? Math.floor(args.offset)
          : 0
      const limit =
        typeof args.limit === "number" && args.limit > 0
          ? Math.floor(args.limit)
          : raw.length
      return {
        text: JSON.stringify(raw.slice(offset, offset + limit), null, 2),
      }
    }
    return { text: JSON.stringify(raw, null, 2) }
  }

  if (name === "grep" || name === "glob") {
    const out = await gatewayGrepOrGlob(ctx, name, args)
    if (out.status >= 400) {
      return {
        text: `Error: ${errorText(out.body, `HTTP ${out.status}`)}`,
        isError: true,
      }
    }
    return { text: JSON.stringify(unwrap(out.body), null, 2) }
  }

  if (name === "write") {
    const uri = String(args.uri ?? "")
    const content = String(args.content ?? "")
    const mode = typeof args.mode === "string" ? args.mode : "replace"
    const out = await gatewayWrite(ctx, uri, {
      content,
      mode,
      wait: Boolean(args.wait),
    })
    if (out.status >= 400) {
      return {
        text: `Error: ${errorText(out.body, `HTTP ${out.status}`)}`,
        isError: true,
      }
    }
    return { text: `Wrote ${uri}.` }
  }

  if (name === "edit") {
    const uri = String(args.uri ?? "")
    const oldString = String(args.old_string ?? "")
    const newString = String(args.new_string ?? "")
    const replaceAll = Boolean(args.replace_all)
    const current = await gatewayRead(ctx, uri, { raw: true })
    if (current.status >= 400) {
      return {
        text: `Error: ${errorText(current.body, `HTTP ${current.status}`)}`,
        isError: true,
      }
    }
    const raw = unwrap(current.body)
    const text =
      typeof raw === "string"
        ? raw
        : isRecord(raw) && typeof raw.content === "string"
          ? raw.content
          : ""
    if (!oldString || !text.includes(oldString)) {
      return { text: `Error: old_string not found in ${uri}`, isError: true }
    }
    const occurrences = text.split(oldString).length - 1
    if (occurrences > 1 && !replaceAll) {
      return {
        text: `Error: old_string matched ${occurrences} times in ${uri}; set replace_all=true or provide more context`,
        isError: true,
      }
    }
    const updated = replaceAll
      ? text.split(oldString).join(newString)
      : text.replace(oldString, () => newString)
    const wrote = await gatewayWrite(ctx, uri, {
      content: updated,
      mode: "replace",
      wait: Boolean(args.wait),
    })
    if (wrote.status >= 400) {
      return {
        text: `Error: ${errorText(wrote.body, `HTTP ${wrote.status}`)}`,
        isError: true,
      }
    }
    return { text: `Edited ${uri}.` }
  }

  if (name === "remember") {
    const rawMessages = Array.isArray(args.messages) ? args.messages : []
    const messages = rawMessages
      .filter((m): m is Record<string, unknown> => isRecord(m))
      .map((m) => ({
        role: (m.role === "assistant" ? "assistant" : "user") as
          | "user"
          | "assistant",
        content: String(m.content ?? ""),
      }))
    const project =
      typeof args.project === "string" ? args.project.trim() : undefined
    const out = await gatewayRemember(ctx, messages, project)
    if (out.status >= 400) {
      return {
        text: `Error: ${errorText(out.body, `HTTP ${out.status}`)}`,
        isError: true,
      }
    }
    if (project) {
      const result = unwrap(out.body)
      const uri =
        isRecord(result) && typeof result.uri === "string" ? result.uri : ""
      return {
        text: `Stored shared project memory in "${project}"${uri ? ` at ${uri}` : ""}.`,
      }
    }
    return {
      text: `Stored ${messages.length} message(s) in personal memory and committed for extraction.`,
    }
  }

  if (name === "add_resource") {
    const path = typeof args.path === "string" ? args.path.trim() : ""
    const tempFileId =
      typeof args.temp_file_id === "string" ? args.temp_file_id.trim() : ""
    const addType =
      typeof args.add_type === "string" ? args.add_type.trim() : ""
    const to = typeof args.to === "string" ? args.to.trim() : ""
    const parent = typeof args.parent === "string" ? args.parent.trim() : ""
    const description =
      typeof args.description === "string" ? args.description : ""
    const processingMode =
      typeof args.processing_mode === "string"
        ? args.processing_mode
        : "semantic_and_vectors"
    const tags = Array.isArray(args.tags)
      ? args.tags.map((t) => String(t))
      : undefined
    const tagMode =
      typeof args.tag_mode === "string" ? args.tag_mode : "replace"

    if (!tempFileId && !path) {
      return {
        text: "Error: provide either 'path' (remote URL or local file) or 'temp_file_id'.",
        isError: true,
      }
    }
    if (!tempFileId && !addType && TEMP_FILE_ID_RE.test(path)) {
      return {
        text: `Error: '${path}' looks like a temp_file_id; pass it as temp_file_id.`,
        isError: true,
      }
    }

    if (tempFileId || addType || REMOTE_SOURCE_RE.test(path)) {
      const out = await gatewayAddResource(ctx, {
        ...(path ? { path } : {}),
        ...(tempFileId ? { temp_file_id: tempFileId } : {}),
        ...(addType ? { add_type: addType } : {}),
        ...(description ? { reason: description } : {}),
        ...(typeof args.watch_interval === "number"
          ? { watch_interval: args.watch_interval }
          : {}),
        processing_mode: processingMode,
        ...(to ? { to } : {}),
        ...(parent ? { parent } : {}),
        ...(tags ? { tags, tag_mode: tagMode } : {}),
        ...(isRecord(args.args) ? { args: args.args } : {}),
        wait: false,
      })
      if (out.status >= 400) {
        return {
          text: `Error: ${errorText(out.body, `HTTP ${out.status}`)}`,
          isError: true,
        }
      }
      const res = unwrap(out.body)
      const rootUri =
        isRecord(res) && typeof res.root_uri === "string" ? res.root_uri : ""
      return {
        text: rootUri
          ? `Resource added: ${rootUri}`
          : "Resource added (processing in background).",
      }
    }

    const target = resolveResourceWriteTarget(ctx, to, parent)
    if (!target.ok) {
      return { text: `Error: ${target.error}`, isError: true }
    }
    const issued = issueGatewayUploadToken(ctx, {
      accountId: target.accountId,
      projectSlug: target.projectSlug,
      rawTo: to,
      rawParent: parent,
      to: target.to,
      parent: target.parent,
      description,
      processingMode,
      tags,
      tagMode,
    })
    return {
      text: [
        "Local file detected — upload it to ingest this resource.",
        "",
        'HTTP POST the file bytes (multipart/form-data, field name "file") to:',
        "",
        `  ${issued.uploadUrl}`,
        "",
        "The URL's token authorizes the upload (no API key needed); the server ingests the file automatically once received, with no second call.",
        `Upload limit: ${UPLOAD_LIMIT_LABEL} for the entire multipart request. A directory or repository cannot be uploaded as is: archive it first (tar czf) and upload the archive. Do not pass add_type unless the Connector integration is enabled.`,
        `This upload URL expires at ${new Date(issued.expiresAt).toISOString()}.`,
      ].join("\n"),
    }
  }

  if (name === "forget") {
    const uri = String(args.uri ?? "")
    const recursive = Boolean(args.recursive)
    const out = await gatewayDelete(ctx, uri, recursive)
    if (out.status >= 400) {
      return {
        text: `Error: ${errorText(out.body, `HTTP ${out.status}`)}`,
        isError: true,
      }
    }
    return { text: `Deleted ${uri}.` }
  }

  if (name === "list_watches") {
    const out = await gatewayListWatches(ctx)
    if (out.status >= 400) {
      return {
        text: `Error: ${errorText(out.body, `HTTP ${out.status}`)}`,
        isError: true,
      }
    }
    const items = unwrap(out.body)
    if (!Array.isArray(items) || items.length === 0) {
      return { text: "No watch tasks." }
    }
    const lines = items.map((item) => {
      const rec = isRecord(item) ? item : {}
      const uri = String(rec.to_uri ?? "(no uri)")
      const interval = rec.watch_interval ?? "?"
      const active = rec.is_active === false ? "paused" : "active"
      return `- ${uri}  interval=${interval}m  ${active}`
    })
    return { text: lines.join("\n") }
  }

  if (name === "cancel_watch") {
    const toUri = String(args.to_uri ?? "")
    const out = await gatewayCancelWatch(ctx, toUri)
    if (out.status >= 400) {
      return {
        text: `Error: ${errorText(out.body, `HTTP ${out.status}`)}`,
        isError: true,
      }
    }
    return { text: `Cancelled watch for ${toUri}.` }
  }

  return { text: `Unknown tool: ${name}`, isError: true }
}

const MAX_MCP_SESSIONS = 1024
const mcpSessions = new Map<string, { userId: string; createdAt: number }>()

function pruneSessions() {
  const cutoff = Date.now() - 24 * 60 * 60_000
  for (const [id, s] of mcpSessions) {
    if (s.createdAt < cutoff) mcpSessions.delete(id)
  }
  while (mcpSessions.size >= MAX_MCP_SESSIONS) {
    const oldest = mcpSessions.keys().next().value
    if (!oldest) break
    mcpSessions.delete(oldest)
  }
}

function rpcOk(id: string | number | null | undefined, result: unknown) {
  return { jsonrpc: "2.0", id: id ?? null, result }
}

function rpcErr(
  id: string | number | null | undefined,
  code: number,
  message: string,
) {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message } }
}

export async function handleVikingMcp(
  req: Request,
  url: URL,
  db: Db,
  options: GatewayOptions = {},
): Promise<Response> {
  const ctx = await authenticateGateway(req, url, db, options)

  if (req.method === "DELETE") {
    const sid = req.headers.get("mcp-session-id")
    if (sid) {
      const existing = mcpSessions.get(sid)
      if (existing && existing.userId === ctx.user.id) {
        mcpSessions.delete(sid)
      }
    }
    return new Response(null, { status: 204 })
  }
  if (req.method !== "POST") {
    return Response.json(rpcErr(null, -32600, "Method not allowed"), {
      status: 405,
      headers: { allow: "POST, DELETE" },
    })
  }

  const parsed = (await req.json().catch(() => null)) as
    | JsonRpcRequest
    | JsonRpcRequest[]
    | null
  if (!parsed) {
    return Response.json(rpcErr(null, -32700, "Parse error"), { status: 400 })
  }

  const messages = Array.isArray(parsed) ? parsed : [parsed]
  let sessionId = req.headers.get("mcp-session-id")?.trim() ?? ""
  const responses: unknown[] = []

  for (const msg of messages) {
    const method = msg.method ?? ""
    const hasId = Object.hasOwn(msg, "id")
    if (method === "initialize") {
      pruneSessions()
      sessionId = randomToken().slice(0, 24)
      mcpSessions.set(sessionId, { userId: ctx.user.id, createdAt: Date.now() })
      responses.push(
        rpcOk(msg.id, {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: "open-bot-viking-gateway", version: "1.0.0" },
        }),
      )
      continue
    }
    if (method === "notifications/initialized" || !hasId) {
      continue
    }
    if (method === "ping") {
      responses.push(rpcOk(msg.id, {}))
      continue
    }
    if (method === "tools/list") {
      responses.push(rpcOk(msg.id, { tools: MCP_TOOLS }))
      continue
    }
    if (method === "tools/call") {
      const params = isRecord(msg.params) ? msg.params : {}
      const toolName = String(params.name ?? "")
      const toolArgs = isRecord(params.arguments) ? params.arguments : {}
      const outcome = await runTool(ctx, toolName, toolArgs)
      responses.push(
        rpcOk(msg.id, {
          content: [{ type: "text", text: outcome.text }],
          ...(outcome.isError ? { isError: true } : {}),
        }),
      )
      continue
    }
    responses.push(rpcErr(msg.id, -32601, `Method not found: ${method}`))
  }

  const headers: Record<string, string> = {
    "content-type": "application/json",
  }
  if (sessionId) headers["mcp-session-id"] = sessionId
  if (responses.length === 0)
    return new Response(null, { status: 202, headers })
  const body = Array.isArray(parsed) ? responses : responses[0]
  return new Response(JSON.stringify(body), { status: 200, headers })
}
