// Only the operation and receipt live in the bucket. Approval is also the
// one-shot dispatch: a desktop bearer is shared, never a thread capability.
import { resolve4 } from "node:dns/promises"
import { isIPv4 } from "node:net"
import { browserKeyApproval } from "../../../packages/message-sync/plugin-key"
import { readBoundedBytes, readBoundedJson } from "./body-limit"
import {
  type ChatPick,
  type chatModelRequests,
  chatPick,
} from "./chat-model-request"
import {
  applicationTarget,
  type Binding,
  canonicalTarget,
  protectedVault,
  type Slot,
  slots,
} from "./protected-vault"
import type {
  ProviderCard,
  ProviderSave,
  providerSecretsFor,
} from "./provider-secret-store"
import {
  permittedInputs,
  projectResponse,
  validGrant,
} from "./secret-automation"
import {
  GITHUB_SLOT,
  GitGrantStore,
  type GitLeaseInput,
  type GitMode,
  GIT_LEASE_DURATIONS,
  parseGitHubRepo,
  proxyGitRequest,
  validGitLease,
} from "./secret-git"

function endpoint(value: unknown) {
  if (typeof value !== "string") return null
  const method = value.startsWith("GET ")
    ? "GET"
    : value.startsWith("POST ")
      ? "POST"
      : null
  if (!method) return null
  const destination = value.slice(method.length + 1)
  if (
    destination.length > 512 ||
    !/^https:\/\/(?:[a-z0-9][a-z0-9-]{0,62}\.)+[a-z]{2,63}\/[\w./~-]*$/.test(
      destination,
    ) ||
    URL.parse(destination)?.href !== destination ||
    /(?:^|\.)(localhost|local|internal|github\.com|cloudflare\.com)$/.test(
      new URL(destination).hostname,
    )
  )
    return null
  return { method, destination } as const
}
function allowed(binding: Binding) {
  return binding.endpoints ?? [`${binding.method} ${binding.destination}`]
}
function declare(target: unknown, input: Record<string, unknown>): Slot | null {
  const app = applicationTarget(target)
  const { destination, method, expiresIn, authHeader } = input
  // Credential headers only: never let a declaration set routing or framing.
  if (
    authHeader !== undefined &&
    (typeof authHeader !== "string" ||
      authHeader.length > 64 ||
      !/^(?:[a-z][a-z0-9]*-)*(?:key|token|apikey|secret)$/i.test(authHeader) ||
      /^(?:proxy|sec|x-forwarded)-/i.test(authHeader))
  )
    return null
  const endpoints = input.endpoints === undefined ? [] : input.endpoints
  if (!Array.isArray(endpoints)) return null
  const pairs = [...endpoints]
  if (destination !== undefined || method !== undefined) {
    if (
      typeof destination !== "string" ||
      (method !== "GET" && method !== "POST")
    )
      return null
    pairs.unshift(`${method} ${destination}`)
  }
  const first = endpoint(pairs[0])
  if (
    !app ||
    !first ||
    pairs.length > 12 ||
    new Set(pairs).size !== pairs.length ||
    !pairs.every(endpoint) ||
    typeof expiresIn !== "number" ||
    !Number.isInteger(expiresIn) ||
    expiresIn < 60 ||
    expiresIn > 2592000
  )
    return null
  return {
    ...app,
    binding: {
      ...first,
      ...(pairs.length > 1 ? { endpoints: pairs } : {}),
      ...(authHeader ? { authHeader } : {}),
      expiresAt: Date.now() + expiresIn * 1000,
    },
  }
}

// Pin a public A record for this one connection, retaining TLS host validation.
export function publicAddress(ip: string) {
  return (
    isIPv4(ip) &&
    !/^(?:(?:0|10|127|22[4-9]|23\d|24\d|25[0-5])\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.(?:0|168|88)\.|198\.(?:18|19|51)\.|203\.0\.113\.|168\.63\.129\.16$)/.test(
      ip,
    )
  )
}

type Operation = {
  chat?: ChatPick
  speechLanguage?: string
  speechTest?: "stt" | "tts"
  speechResult?: string
  provider?: Omit<ProviderCard, "label" | "action">
  jsonBody?: string
  vault?: {
    slot: Slot
    revision: string | null
    mode: "store" | "link" | "revoke" | "use"
    link: boolean
  }
  plugin?: {
    target: PluginSecretTarget
    keySite?: string
    account?: string
    baseUrl?: string
  }
  git?: {
    repo: string
    mode: GitMode
    leaseDurations: readonly number[]
  }
  gitGrant?: {
    id: string
    kind: "oneshot" | "lease"
    expiresAt: number
  }
  label: string
  action: string
  url: string
  method: "GET" | "POST"
}
export type PluginSecretTarget = {
  pluginId: string
  pluginName: string
  installation: string
  browserEligible: boolean
  kind: "vault" | "config"
  key: string
  // Fingerprint of the stored value at request time; a moved fingerprint at
  // submit refuses, so a stale approval never clobbers a newer secret.
  revision: string
}
export type PluginSecretsAdapter = {
  target(
    owner: string,
    pluginId: string,
    kind: "vault" | "config",
    key: string,
  ): PluginSecretTarget | null
  apply(
    owner: string,
    target: PluginSecretTarget,
    token: string,
    meta: { account?: string; baseUrl?: string },
  ): Promise<{ result: Result; note?: string }>
}
export type Result = "accepted" | "refused" | "unknown"
type Card = Operation & {
  id: string
  sessionId: string
  expiresAt: number
  status:
    | "pending"
    | "browser-approved"
    | "running"
    | "expired"
    | "declined"
    | "cancelled"
    | Result
}

function operation(name: unknown, target: unknown): Operation | null {
  if (typeof target !== "string") return null
  if (
    name === "github.repo.check" &&
    /^[\w-]{1,39}\/[\w-][\w.-]{0,99}$/.test(target)
  )
    return {
      label: "GitHub token",
      action: `Check repository access: ${target}`,
      url: `https://api.github.com/repos/${target}`,
      method: "GET",
    }
  if (name === "cloudflare.token.verify" && !target)
    return {
      label: "Cloudflare API token",
      action: "Verify token is active",
      url: "https://api.cloudflare.com/client/v4/user/tokens/verify",
      method: "GET",
    }
  if (
    name === "cloudflare.pages.retry" &&
    /^[a-f0-9]{32}\/[a-z0-9-]{1,63}\/[a-f0-9-]{36}$/.test(target)
  ) {
    const [account, project, deployment] = target.split("/")
    return {
      label: "Cloudflare API token",
      action: `Redeploy ${project} (may publish to production)`,
      url: `https://api.cloudflare.com/client/v4/accounts/${account}/pages/projects/${project}/deployments/${deployment}/retry`,
      method: "POST",
    }
  }
  return null
}

function queryString(entries: unknown) {
  if (!Array.isArray(entries) || !entries.length || entries.length > 32)
    return null
  const params = new URLSearchParams()
  for (const entry of entries) {
    if (typeof entry !== "string") return null
    const i = entry.indexOf("=")
    if (i < 1 || !/^[a-zA-Z0-9_.[\]-]{1,64}$/.test(entry.slice(0, i)))
      return null
    params.append(entry.slice(0, i), entry.slice(i + 1))
  }
  const encoded = params.toString()
  return encoded.length <= 2048 ? `?${encoded}` : null
}

export async function executeSecret(
  op: Operation,
  token: string,
  address?: string,
): Promise<Result> {
  const app =
    op.vault?.slot.provider === "application" ? op.vault.slot.binding : null
  if (
    app &&
    (!address ||
      !publicAddress(address) ||
      !allowed(app).includes(`${op.method} ${op.url.split("?")[0]}`) ||
      op.url.includes("#") ||
      new URL(op.url).href !== op.url ||
      (op.method === "POST"
        ? op.url.includes("?")
        : op.jsonBody !== undefined) ||
      app.expiresAt <= Date.now())
  )
    return "refused"
  if (app || op.label === "GitHub token") {
    const response = await sendPinned(op, token, address, false)
    if (!response) return "unknown"
    const code = response.status
    return (app ? code >= 200 && code < 300 : code === 200)
      ? "accepted"
      : code >= 400 && code < 500
        ? "refused"
        : "unknown"
  }
  const res = await fetch(op.url, {
    method: op.method,
    redirect: "error",
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(12000),
  })
  if (res.status >= 400 && res.status < 500) return "refused"
  if (!res.ok) return "unknown"
  const body = (await res.json()) as {
    success?: boolean
    result?: { status?: string; id?: string }
  }
  if (body.success === false) return "refused"
  if (body.success !== true) return "unknown"
  if (op.method === "POST") return body.result?.id ? "accepted" : "unknown"
  return body.result?.status === "active" ? "accepted" : "refused"
}

async function sendPinned(
  op: Operation,
  token: string,
  address: string | undefined,
  capture: boolean,
) {
  const app =
    op.vault?.slot.provider === "application" ? op.vault.slot.binding : null
  // No shell, startup config, inherited proxies or redirects. The final three
  // bytes are curl's status, never parsed from a provider-controlled line.
  const proc = Bun.spawn(
    [
      "/usr/bin/curl",
      "-q",
      ...(app
        ? [
            "--proto",
            "=https",
            "--globoff",
            "--noproxy",
            "*",
            "--resolve",
            `${new URL(op.url).hostname}:443:${address}`,
            "--request",
            op.method,
          ]
        : []),
      "-s",
      "--max-time",
      "12",
      "-H",
      "@-",
      ...(app && op.jsonBody
        ? ["-H", "Content-Type: application/json", "--data-raw", op.jsonBody]
        : []),
      ...(capture ? ["--max-filesize", "262144"] : ["-o", "/dev/null"]),
      "-w",
      "%{http_code}",
      op.url,
    ],
    {
      env: {},
      cwd: "/",
      stdin: Buffer.from(
        app?.authHeader
          ? `${app.authHeader}: ${token}\n`
          : `Authorization: Bearer ${token}\n`,
      ),
      stdout: "pipe",
      stderr: "ignore",
    },
  )
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of proc.stdout) {
    size += chunk.length
    if (size > 262147) {
      proc.kill()
      await proc.exited
      return null
    }
    chunks.push(Buffer.from(chunk))
  }
  if (await proc.exited) return null
  const text = Buffer.concat(chunks).toString()
  const status = Number(text.slice(-3))
  return status >= 100 && status <= 599
    ? { status, body: text.slice(0, -3) }
    : null
}

type Context = {
  userId: string
  origin: string | null // null = desktop principal
  valid: (session: string) => Promise<boolean>
  changed: (session: string) => void
  wake: (session: string, message: string) => void
  plugins: PluginSecretsAdapter
  chat?: ReturnType<typeof chatModelRequests>
  providers?: ReturnType<typeof providerSecretsFor>
}
export const SECRET_SERVER_CAPABILITIES = [
  "custom-slots",
  "endpoints",
  "plugin-store",
  "plugin-key-site",
  "provider-store",
  "fetch",
  "list-vault",
  "capabilities",
  "github-git",
] as const

function parseClientCapabilities(req: Request): string[] {
  const raw = req.headers.get("x-open-bot-cli-capabilities") ?? ""
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
}

function capabilityHeaders(req: Request, agent: boolean): Record<string, string> {
  if (!agent) return {}
  const client = new Set(parseClientCapabilities(req))
  const stale = SECRET_SERVER_CAPABILITIES.some((cap) => !client.has(cap))
  return {
    "x-open-bot-secret-capabilities": SECRET_SERVER_CAPABILITIES.join(","),
    ...(stale ? { "x-open-bot-cli-stale": "1" } : {}),
  }
}

const reply = (
  data: unknown,
  status = 200,
  extraHeaders?: Record<string, string>,
) =>
  Response.json(data, {
    status,
    headers: { "cache-control": "no-store", ...(extraHeaders ?? {}) },
  })
const fail = (status: number, error: string) => reply({ error }, status)

export class SecretRequests {
  private rows = new Map<
    string,
    {
      owner: string
      card: Card
      settingRevision?: string
      testController?: AbortController
      timer: ReturnType<typeof setTimeout>
    }
  >()
  pendingFor(owner:string,session:string) {
    return [...this.rows.values()].some(r=>r.owner===owner && r.card.sessionId===session &&
      (r.card.status==="pending" || r.card.status==="browser-approved"))
  }
  private starts = new Map<string, number[]>()
  private fetches = new Map<string, number[]>()
  private gitGrants: GitGrantStore
  constructor(
    private execute = executeSecret,
    private ttl = 600000,
    private vault = protectedVault,
    private lookup = (host: string) => resolve4(host),
    private send = sendPinned,
    private gitOptions?: {
      fetchImpl?: typeof fetch
      upstreamOrigin?: string
      timeoutMs?: number
      now?: () => number
    },
  ) {
    this.gitGrants = new GitGrantStore(gitOptions?.now)
  }

  clear(owner?: string, session?: string) {
    for (const [id, row] of this.rows) {
      if (
        (owner && owner !== row.owner) ||
        (session && session !== row.card.sessionId)
      )
        continue
      clearTimeout(row.timer)
      row.testController?.abort()
      this.rows.delete(id)
    }
    if (!owner) this.starts.clear()
    else if (!session) this.starts.delete(owner)
    if (!owner) this.fetches.clear()
    else if (!session) this.fetches.delete(owner)
    if (!owner) this.gitGrants.purgeOwner()
    else if (!session) this.gitGrants.purgeOwner(owner)
  }

  private finish(
    ctx: Context,
    card: Card,
    status: Card["status"],
    note?: string,
    wake = true,
  ) {
    const row = this.rows.get(card.id)
    if (!row) return
    clearTimeout(row.timer)
    card.status = status
    row.timer = setTimeout(() => this.rows.delete(card.id), 300000)
    ctx.changed(card.sessionId)
    if (status !== "cancelled" && wake) {
      const instruction =
        status === "accepted"
          ? card.speechTest
            ? "Report the test result."
            : "Continue the task. Acceptance does not confirm deployment completion."
          : "Do not retry or ask for credentials in chat."
      ctx.wake(
        card.sessionId,
        `[secret request] ${card.id}: ${status}. Emitted at ${new Date().toISOString()}. ${instruction}${note ? ` ${note}` : ""}`,
      )
    }
  }

  private resolve(
    owner: string,
    name: unknown,
    target: unknown,
    source: unknown,
    input: Record<string, unknown>,
    plugins: PluginSecretsAdapter,
  ): Operation | null {
    if (name !== "api.request" && ("query" in input || "json" in input))
      return null
    if ("endpoint" in input && name !== "api.request") return null
    const declaring = [
      "destination",
      "method",
      "expiresIn",
      "authHeader",
      "endpoints",
    ].some((k) => Object.hasOwn(input, k))
    if (declaring && (name !== "vault.store" || source)) return null
    if (name === "plugin.store") {
      const id =
        typeof target === "string"
          ? (/^plugin\/([a-z0-9][a-z0-9-]{1,62})$/.exec(target)?.[1] ?? null)
          : null
      const raw = typeof source === "string" ? source : ""
      const kind = raw.startsWith("config/")
        ? ("config" as const)
        : ("vault" as const)
      const key = kind === "config" ? raw.slice("config/".length) : raw
      if (
        !id ||
        !key ||
        key.length > 128 ||
        (kind === "vault" && raw.includes("/"))
      )
        return null
      if (kind === "config" && ("account" in input || "baseUrl" in input))
        return null
      const meta = (value: unknown, cap: number) => {
        if (typeof value !== "string") return null
        const trimmed = value.trim()
        return trimmed && trimmed.length <= cap && !/[\s\0]/.test(trimmed)
          ? trimmed
          : null
      }
      const account = "account" in input ? meta(input.account, 128) : undefined
      const baseUrl = "baseUrl" in input ? meta(input.baseUrl, 512) : undefined
      if (account === null || baseUrl === null) return null
      const found = plugins.target(owner, id, kind, key)
      if (!found) return null
      const site = input.keySite
      // This is the public site shown for consent, never a URL to fetch.
      if (
        "keySite" in input &&
        (typeof site !== "string" ||
          site.length > 160 ||
          !/^https:\/\/(?:[a-z0-9][a-z0-9-]{0,62}\.)+[a-z]{2,63}$/.test(site) ||
          site.includes("xn--") ||
          !endpoint("GET " + site + "/") ||
          !found.browserEligible ||
          account ||
          baseUrl)
      )
        return null
      return {
        label: `${found.pluginName} · ${kind === "vault" ? "vault key" : "setting"}`,
        action:
          kind === "vault"
            ? `Save API key for ${found.pluginName} (${found.key})`
            : `Save secret setting ${found.key} for ${found.pluginName}`,
        url: `plugin/${found.pluginId}/${found.key}`,
        method: "POST",
        plugin: {
          target: found,
          ...(typeof site === "string" ? { keySite: site } : {}),
          ...(account ? { account } : {}),
          ...(baseUrl ? { baseUrl } : {}),
        },
      }
    }
    if (name === "api.request") {
      const slot = this.vault.application(owner, source)
      if (!slot || target !== "") return null
      const query = input.query === undefined ? "" : queryString(input.query)
      const choices = allowed(slot.binding)
      const choice =
        input.endpoint === undefined && choices.length === 1
          ? choices[0]
          : input.endpoint
      if (typeof choice !== "string" || !choices.includes(choice)) return null
      const selected = endpoint(choice)
      if (!selected || query === null || (query && selected.method !== "GET"))
        return null
      let jsonBody: string | undefined
      if (input.json !== undefined) {
        if (
          selected.method !== "POST" ||
          typeof input.json !== "string" ||
          Buffer.byteLength(input.json) > 4096
        )
          return null
        try {
          const parsed = JSON.parse(input.json)
          if (!parsed || typeof parsed !== "object") return null
          jsonBody = JSON.stringify(parsed)
        } catch {
          return null
        }
      }
      const { linked, revision } = this.vault.metadata(owner, slot)
      return linked
        ? {
            label: slot.label,
            action: "Send application token once",
            url: selected.destination + query,
            jsonBody,
            method: selected.method,
            vault: { slot, revision, mode: "use", link: true },
          }
        : null
    }
    if (name === "github.git.read" || name === "github.git.push") {
      const repo = parseGitHubRepo(target)
      const slot = GITHUB_SLOT
      if (!repo || source !== slot.target) return null
      const { revision, linked } = this.vault.metadata(owner, slot)
      if (!linked || !revision) return null
      const mode: GitMode = name === "github.git.push" ? "push" : "read"
      return {
        label: slot.label,
        action:
          mode === "push"
            ? `Authorize git push to ${repo}`
            : `Authorize git read (clone/fetch/pull) for ${repo}`,
        url: `https://github.com/${repo}.git`,
        method: mode === "push" ? "POST" : "GET",
        vault: { slot, revision, mode: "use", link: true },
        git: { repo, mode, leaseDurations: GIT_LEASE_DURATIONS[mode] },
      }
    }
    const op = operation(name, target)
    if (op && !source) return op
    const slot = declaring
      ? declare(target, input)
      : (slots.find((s) =>
          op
            ? s.target === source && s.label === op.label
            : s.target === target || `protected/${s.provider}` === target,
        ) ?? (!op ? this.vault.application(owner, target) : null))
    if (!slot) return null
    if (
      slot.provider === "application" &&
      name !== "vault.revoke" &&
      slot.binding.expiresAt <= Date.now()
    )
      return null
    const { revision, linked } = this.vault.metadata(owner, slot)
    if (op)
      return linked
        ? { ...op, vault: { slot, revision, mode: "use", link: true } }
        : null
    if (source) return null
    // A replacement always needs a fresh declaration and dashboard consent.
    if (
      slot.provider === "application" &&
      ((!declaring && name === "vault.store") ||
        (slot.binding.automation && name === "vault.link"))
    )
      return null
    const mode =
      name === "vault.store"
        ? "store"
        : name === "vault.link"
          ? "link"
          : name === "vault.revoke"
            ? "revoke"
            : null
    if (!mode || (mode !== "store" && (!revision || target !== slot.target)))
      return null
    const link = mode !== "revoke" && (linked || target === slot.target)
    const action =
      mode === "store"
        ? `${revision ? "Replace" : "Save"} encrypted token${link ? " and enable API requests" : ""}`
        : mode === "link"
          ? "Enable API requests with the saved token"
          : "Disable API requests and keep the saved token"
    return {
      label: slot.label,
      method: "POST",
      url:
        link || mode === "revoke" ? slot.target : `protected/${slot.provider}`,
      action,
      vault: { slot, revision, mode, link },
    }
  }
  private async fetchApproved(req: Request, ctx: Context) {
    const input = (await req.json().catch(() => null)) as Record<
      string,
      unknown
    > | null
    if (
      !input ||
      typeof input !== "object" ||
      Array.isArray(input) ||
      Object.keys(input).some(
        (k) => !["source", "endpoint", "query", "json"].includes(k),
      )
    )
      return fail(400, "Invalid API call")
    const owner = ctx.userId
    const op = this.resolve(
      owner,
      "api.request",
      "",
      input.source,
      input,
      ctx.plugins,
    )
    const v = op?.vault
    if (
      !op ||
      !v?.revision ||
      v.slot.provider !== "application" ||
      !v.slot.binding.automation
    )
      return fail(403, "No active authorization for this operation")
    const grant = v.slot.binding.automation
    if (!permittedInputs(grant, op.url, op.jsonBody))
      return fail(403, "Parameters outside authorization")
    const now = Date.now()
    const recent = (this.fetches.get(owner) ?? []).filter(
      (t) => t > now - 60000,
    )
    if (recent.length >= 60) return fail(429, "Too many API calls")
    this.fetches.set(owner, [...recent, now])
    const ips = await Promise.race([
      this.lookup(new URL(op.url).hostname),
      Bun.sleep(5000).then(() => []),
    ])
    if (!ips[0] || !ips.every(publicAddress))
      return fail(403, "Destination unavailable")
    const token = this.vault.claim(
      owner,
      v.slot,
      v.revision,
      `${op.method} ${op.url.split("?")[0]}`,
    )
    if (!token) return fail(403, "Authorization changed, expired or exhausted")
    try {
      const result = await this.send(op, token, ips[0], grant.fields.length > 0)
      if (!result) return fail(502, "API outcome unknown; do not replay")
      const { status, body } = result
      if (status < 200 || status >= 300)
        return reply({ status, error: "API call failed" }, 502)
      const data = projectResponse(body, grant.fields, token)
      if (data) return reply({ status, data })
    } catch {
      /* Never forward provider or parser errors */
    }
    return fail(502, "API response unavailable; do not replay")
  }
  // This endpoint is dashboard-only. Return the sample directly to the
  // submitting tab. The shared card, status API and wake contain only a result.
  private async testSpeech(req: Request, id: string, ctx: Context) {
    const row = this.rows.get(id)
    if (!row || row.owner !== ctx.userId) return fail(404, "Request not found")
    const { card, settingRevision } = row
    const kind = card.speechTest
    const tests = ctx.providers?.tests
    if (
      !kind ||
      !tests ||
      !settingRevision ||
      req.headers.get("x-open-bot-session") !== card.sessionId ||
      req.headers.get("x-open-bot-speech-test") !== kind
    )
      return fail(403, "Wrong chat or speech test")
    if (card.status !== "pending") return fail(409, "Test no longer pending")
    let recording: { audio: Uint8Array; mime: string } | undefined
    if (kind === "stt") {
      const mime = req.headers
        .get("content-type")
        ?.split(";")[0]
        ?.trim()
        .toLowerCase()
      if (!mime || !/^audio\/(webm|ogg|mp4|wav)$/.test(mime))
        return fail(400, "Expected a microphone recording")
      const bytes = await readBoundedBytes(req, 512 * 1024).catch(() => null)
      if (!bytes?.length) return fail(400, "Missing or oversized recording")
      recording = { audio: bytes, mime }
    } else if (
      req.body &&
      (await readBoundedBytes(req, 0).catch(() => null)) === null
    )
      return fail(400, "Playback uses a fixed sample")
    if (!(await ctx.valid(card.sessionId))) return fail(409, "Chat unavailable")
    if (
      this.rows.get(id) !== row ||
      card.status !== "pending" ||
      Date.now() >= card.expiresAt ||
      req.signal.aborted
    )
      return fail(409, "Test no longer pending")
    card.status = "running"
    ctx.changed(card.sessionId)
    const controller = new AbortController()
    row.testController = controller
    const signal = AbortSignal.any([
      controller.signal,
      req.signal,
      AbortSignal.timeout(120000),
    ])
    const finish = (status: Result, message: string) => {
      card.speechResult = message
      this.finish(ctx, card, status, message)
    }
    const failed = (code: number, message: string) => {
      finish(code === 502 ? "unknown" : "refused", message)
      return fail(code, message)
    }
    try {
      const sample = await tests.run(kind, settingRevision, signal, recording)
      signal.throwIfAborted()
      if (!sample)
        return failed(
          409,
          "Speech settings changed or became unavailable. No test was run.",
        )
      if (sample.audio) {
        finish(
          "accepted",
          "Playback generated an audio sample. Listening quality was not verified.",
        )
        return sample.audio
      }
      if (!sample.text) return failed(422, "Transcription returned no speech.")
      finish(
        "accepted",
        "Transcription returned text. Accuracy was not verified.",
      )
      return reply({ text: sample.text })
    } catch {
      return failed(
        502,
        "Speech test failed or was interrupted. Check Voice settings before retrying.",
      )
    } finally {
      delete row.testController
    }
  }

  async handle(req: Request, url: URL, ctx: Context) {
    try {
      return await this.route(req, url, ctx)
    } catch {
      return fail(503, "Secret service unavailable")
    }
  }
  private async route(req: Request, url: URL, ctx: Context) {
    const { userId, origin } = ctx
    const agent = origin === null
    const path = url.pathname.slice("/api/secrets/".length)
    const own = () =>
      Array.from(this.rows.values())
        .filter((r) => r.owner === userId)
        .map((r) => r.card)
    if (path === "requests" && req.method === "GET") {
      const session = url.searchParams.get("sessionId")
      return reply({ requests: own().filter((c) => c.sessionId === session) })
    }
    if (!agent && req.method !== "GET") {
      if (
        req.headers.get("origin") !== origin ||
        !/^(https:\/\/|http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$)/.test(
          origin,
        )
      )
        return fail(403, "Secure same-origin dashboard required")
    }
    const testId = /^requests\/(sr_[a-f0-9-]+)\/test$/.exec(path)?.[1]
    if (testId && req.method === "POST") {
      if (agent) return fail(403, "Dashboard approval required")
      return this.testSpeech(req, testId, ctx)
    }
    if (path.startsWith("git/")) {
      const githubMeta = this.vault.metadata(userId, GITHUB_SLOT)
      if (!githubMeta.linked || !githubMeta.revision) {
        this.gitGrants.purgeOwner(userId)
      }
      if (agent && path === "git/grants" && req.method === "GET") {
        const repoParam = url.searchParams.get("repo")
        const modeParam = url.searchParams.get("mode")
        const repo =
          repoParam !== null ? parseGitHubRepo(repoParam) : undefined
        if (repoParam !== null && !repo)
          return fail(400, "Invalid repository")
        if (
          modeParam !== null &&
          modeParam !== "read" &&
          modeParam !== "push"
        )
          return fail(400, "Invalid git mode")
        const grants = this.gitGrants
          .list(userId, {
            ...(repo ? { repo } : {}),
            ...(modeParam ? { mode: modeParam } : {}),
          })
          .filter((g) => {
            const full = this.gitGrants.get(userId, g.id)
            return !!full && full.slotRevision === githubMeta.revision
          })
        return reply({ grants }, 200, capabilityHeaders(req, agent))
      }
      if (agent && /^git\/gt_[a-f0-9-]+$/.test(path) && req.method === "DELETE") {
        const grantId = path.slice("git/".length)
        const burned = this.gitGrants.burnOneshot(userId, grantId)
        return reply({ ok: true, burned }, 200, capabilityHeaders(req, agent))
      }
      const revokeMatch =
        !agent && req.method === "POST"
          ? /^git\/leases\/(gt_[a-f0-9-]+)\/revoke$/.exec(path)
          : null
      if (revokeMatch) {
        const revoked = this.gitGrants.revoke(userId, revokeMatch[1])
        if (!revoked) return fail(404, "Git lease not found")
        ctx.changed("")
        return reply({ ok: true })
      }
      if (agent && path.startsWith("git/gt_")) {
        return proxyGitRequest(
          req,
          url,
          path.slice("git/".length),
          userId,
          this.gitGrants,
          this.vault,
          this.gitOptions,
        )
      }
      return fail(403, "Forbidden")
    }
    if (
      req.method === "POST" &&
      (req.headers.get("content-type") !== "application/json" ||
        Number(req.headers.get("content-length") ?? Infinity) > 8192)
    )
      return fail(400, "Expected small JSON request")
    if (path === "capabilities" && req.method === "GET") {
      const clientCaps = parseClientCapabilities(req)
      const clientSet = new Set(clientCaps)
      const missing = SECRET_SERVER_CAPABILITIES.filter(
        (cap) => !clientSet.has(cap),
      )
      return reply(
        {
          capabilities: [...SECRET_SERVER_CAPABILITIES],
          clientCapabilities: clientCaps,
          stale: agent ? missing.length > 0 : false,
          missing: agent ? missing : [],
          refreshGuidance:
            "Refresh the desktop image and container (bun run images && bun run update); never work around a stale ob-secret CLI with raw curl.",
        },
        200,
        capabilityHeaders(req, agent),
      )
    }
    if (agent && path === "providers" && req.method === "GET" && ctx.providers)
      return reply(
        {
          providers: ctx.providers.list(),
          voiceModels: ctx.providers.voiceModels(),
          ttsVoices: ctx.providers.ttsVoices(),
          speechLanguages: ctx.providers.speechLanguages(),
        },
        200,
        capabilityHeaders(req, agent),
      )
    if (path === "vault" && req.method === "GET") {
      const githubMeta = this.vault.metadata(userId, GITHUB_SLOT)
      if (!githubMeta.linked || !githubMeta.revision) {
        this.gitGrants.purgeOwner(userId)
      }
      const gitLeases = this.gitGrants.list(userId).filter((g) => {
        const full = this.gitGrants.get(userId, g.id)
        return !!full && full.slotRevision === githubMeta.revision
      })
      return reply(
        { slots: this.vault.list(userId), gitLeases },
        200,
        capabilityHeaders(req, agent),
      )
    }
    if (agent && path === "fetch" && req.method === "POST")
      return this.fetchApproved(req, ctx)
    if (!agent && path === "vault" && req.method === "POST") {
      const input = (await req.json()) as {
        target: string
        revision: string
        mode: unknown
      }
      const slot =
        slots.find((s) => s.target === canonicalTarget(input?.target)) ??
        this.vault.application(userId, input?.target)
      if (
        !slot ||
        !input.revision ||
        (input.mode !== "delete" &&
          input.mode !== "revoke" &&
          input.mode !== "link")
      )
        return fail(400, "Invalid vault action")
      if (!this.vault.apply(userId, slot, input.revision, input.mode))
        return fail(409, "Refresh vault")
      if (slot.provider === "github") this.gitGrants.purgeOwner(userId)
      return reply({ ok: true })
    }
    if (agent && path === "requests" && req.method === "POST") {
      const input = (await req.json().catch(() => null)) as Record<
        string,
        unknown
      > | null
      const sessionId = input?.sessionId
      if (
        input &&
        Object.hasOwn(input, "keySite") &&
        input.operation !== "plugin.store"
      )
        return fail(400, "A key site is only for a plugin API key")
      let op: Operation | null
      let settingRevision: string | undefined
      if (
        input?.operation === "chat.select" ||
        input?.operation === "chat.default"
      ) {
        const scope = input.operation === "chat.default" ? "default" : "thread"
        const chat = chatPick(input.target, scope)
        if (
          !chat ||
          (input.source !== "" && input.source !== undefined) ||
          Object.keys(input).some(
            (k) => !["sessionId", "operation", "target", "source"].includes(k),
          )
        )
          return fail(
            400,
            "Expected a session and provider/model from ob-thread models",
          )
        op = {
          chat,
          label: "Chat model",
          action:
            scope === "default"
              ? "Set the default for new chats and chats without their own model. Existing model pins stay in place."
              : "Switch only this chat, starting with its next turn.",
          url: `${chat.providerID}/${chat.modelID}`,
          method: "POST",
        }
      } else if (
        input?.operation === "provider.store" ||
        input?.operation === "voice.select" ||
        input?.operation === "voice.speaker" ||
        input?.operation === "voice.language" ||
        input?.operation === "voice.test"
      ) {
        if (
          typeof input.target !== "string" ||
          (input.source !== undefined && input.source !== "") ||
          Object.keys(input).some(
            (k) => !["sessionId", "target", "operation", "source"].includes(k),
          )
        )
          return fail(400, "Expected only a provider target and session")
        if (input.operation === "voice.test") {
          const kind = input.target
          if (kind !== "stt" && kind !== "tts")
            return fail(400, "Expected stt or tts")
          const reviewed = ctx.providers?.tests.review(kind)
          if (!reviewed)
            return fail(
              409,
              "Speech service unavailable. Check Settings → Voice.",
            )
          settingRevision = reviewed.revision
          op = {
            speechTest: kind,
            label: kind === "stt" ? "Test microphone" : "Test playback",
            action: reviewed.action,
            url: reviewed.destination,
            method: "POST",
          }
        } else if (input.operation === "voice.language") {
          const reviewed = ctx.providers?.reviewLanguage(input.target)
          if (!reviewed)
            return fail(
              400,
              "Language unavailable. Check ob-config languages and Settings → Voice.",
            )
          settingRevision = reviewed.revision
          const transcription =
            reviewed.code === "auto"
              ? "Let transcription detect the language."
              : `Use ${reviewed.label} for transcription.`
          const playback =
            reviewed.code === "auto"
              ? "Use the playback provider’s default language behavior."
              : `Use ${reviewed.label} for playback where supported.`
          op = {
            speechLanguage: input.target,
            label: "Speech language",
            action:
              reviewed.side === "stt"
                ? transcription + " Playback stays unchanged."
                : reviewed.side === "tts"
                  ? playback + " Transcription stays unchanged."
                  : transcription + " " + playback,
            url: reviewed.code,
            method: "POST",
          }
        } else {
          const voice = input.operation === "voice.select"
          const speaker = input.operation === "voice.speaker"
          const reviewed = speaker
            ? ctx.providers?.reviewSpeaker(input.target)
            : voice
              ? ctx.providers?.reviewModel(input.target)
              : ctx.providers?.review(input.target)
          if (!reviewed)
            return fail(
              400,
              speaker
                ? "Voice unavailable. Check ob-config voices and Settings → Voice."
                : voice
                  ? "Speech model unavailable. Check ob-config models stt or tts and Settings → Voice."
                  : "Provider unavailable. Check ob-secret providers or Settings.",
            )
          settingRevision = reviewed.revision
          const { label, action, ...provider } = reviewed.card
          op = { provider, label, action, url: provider.target, method: "POST" }
        }
      } else {
        op = this.resolve(
          userId,
          input?.operation === "quick-tool.use"
            ? "api.request"
            : input?.operation,
          canonicalTarget(input?.target ?? ""),
          canonicalTarget(input?.source),
          input ?? {},
          ctx.plugins,
        )
      }
      if (
        !op ||
        (op.vault?.mode === "use" &&
          op.vault.slot.provider === "application" &&
          op.vault.slot.binding.automation) ||
        typeof sessionId !== "string" ||
        !/^ses_[\w-]{1,128}$/.test(sessionId) ||
        Object.keys(input ?? {}).some(
          (k) =>
            ![
              "sessionId",
              "operation",
              "target",
              "source",
              "destination",
              "method",
              "expiresIn",
              "authHeader",
              "endpoints",
              "endpoint",
              "query",
              "json",
              "account",
              "baseUrl",
              "keySite",
            ].includes(k),
        )
      )
        return fail(400, "Invalid session, operation or target")
      const now = Date.now()
      const recent = (this.starts.get(userId) ?? []).filter(
        (t) => t > now - 60000,
      )
      if (recent.length >= 6) return fail(429, "Too many requests")
      this.starts.set(userId, [...recent, now])
      if (!(await ctx.valid(sessionId)))
        return fail(404, "Ordinary desktop chat required")
      if (op.chat) {
        const reviewed = await ctx.chat?.review(sessionId, op.chat)
        if (!reviewed)
          return fail(
            403,
            "Chat model unavailable or locked. Check ob-thread models and team settings.",
          )
        settingRevision = reviewed.revision
      }
      const active = own().filter(
        (c) =>
          c.status === "pending" ||
          c.status === "browser-approved" ||
          c.status === "running",
      )
      if (active.length >= 4 || active.some((c) => c.sessionId === sessionId))
        return fail(409, "Request already active")
      const card: Card = {
        ...op,
        sessionId,
        id: `sr_${crypto.randomUUID()}`,
        status: "pending",
        expiresAt: Date.now() + this.ttl,
      }
      const timer = setTimeout(() => {
        if (card.status === "pending" || card.status === "browser-approved")
          this.finish(ctx, card, "expired")
      }, this.ttl)
      this.rows.set(card.id, { owner: userId, card, timer, settingRevision })
      ctx.changed(sessionId)
      return reply(card, 201, capabilityHeaders(req, agent))
    }
    const [, id, action] =
      /^requests\/(sr_[a-f0-9-]+)(?:\/(submit|decline|browser|plugin-key))?$/.exec(
        path,
      ) ?? []
    const row = id && this.rows.get(id)
    if (!row || row.owner !== userId) return fail(404, "Request not found")
    const { card } = row
    const keyTargetCurrent = () => {
      const target = card.plugin?.target
      if (!target) return false
      const current = ctx.plugins.target(
        userId,
        target.pluginId,
        target.kind,
        target.key,
      )
      return (
        current?.browserEligible &&
        current.installation === target.installation &&
        current.revision === target.revision
      )
    }
    if (!action && req.method === "GET") {
      // The agent checks this immediately before using the website. A stale
      // approval must not send it off to create a key we can no longer save.
      if (card.status === "browser-approved") {
        const valid = await ctx.valid(card.sessionId)
        if (this.rows.get(id) !== row || card.status !== "browser-approved")
          return fail(409, "Browser approval no longer valid")
        const expired = Date.now() >= card.expiresAt
        if (!valid || expired || !keyTargetCurrent()) {
          // Release this chat's pending slot without another wake. Never
          // override a concurrent cancellation or save during validation.
          this.finish(ctx, card, expired ? "expired" : "refused", undefined, false)
          return fail(409, "Browser approval no longer valid")
        }
      }
      return reply(card)
    }
    if (action === "browser" || action === "plugin-key") {
      const approve = action === "browser"
      const plugin = card.plugin
      if (!plugin?.keySite || agent === approve || req.method !== "POST")
        return fail(403, "Plugin key approval required")
      const data = await readBoundedJson(req, 8192).catch(() => null)
      if (
        !data ||
        data.sessionId !== card.sessionId ||
        data.origin !== plugin.keySite ||
        Object.keys(data).some(
          (k) =>
            !["sessionId", "origin", ...(approve ? [] : ["key"])].includes(k),
        )
      )
        return fail(400, "Wrong chat or key site")
      if (!(await ctx.valid(card.sessionId)))
        return fail(409, "Chat unavailable")
      // Recheck after all awaits. A concurrent private save, decline, expiry
      // or second submission must win at most once.
      if (
        this.rows.get(id) !== row ||
        Date.now() >= card.expiresAt ||
        card.status !== (approve ? "pending" : "browser-approved")
      )
        return fail(409, "Request unavailable")
      const target = plugin.target
      if (!keyTargetCurrent()) {
        this.finish(ctx, card, "refused")
        return fail(409, "Plugin or setting changed")
      }
      if (approve) {
        card.status = "browser-approved"
        ctx.changed(card.sessionId)
        ctx.wake(
          card.sessionId,
          browserKeyApproval(card.id, new Date().toISOString()),
        )
        return reply(card)
      }
      if (
        typeof data.key !== "string" ||
        !/^[A-Za-z0-9._~+/=-]{1,4096}$/.test(data.key)
      )
        return fail(400, "Invalid API key format")
      // Return the receipt directly to the running agent, without another wake.
      card.status = "running"
      ctx.changed(card.sessionId)
      try {
        const saved = await ctx.plugins.apply(userId, target, data.key, {})
        this.finish(ctx, card, saved.result, undefined, false)
        return reply({ status: saved.result })
      } catch {
        this.finish(ctx, card, "unknown", undefined, false)
        return fail(
          503,
          "Save unconfirmed. Check plugin settings before continuing.",
        )
      }
    }
    if (action === "submit" && card.speechTest)
      return fail(400, "Use the speech test card")
    if (
      agent
        ? action || req.method !== "DELETE"
        : !action || req.method !== "POST"
    )
      return fail(403, "Forbidden")
    const data = agent
      ? null
      : ((await req.json().catch(() => null)) as {
          sessionId?: unknown
          token?: unknown
          speechLanguage?: unknown
          speaker?: unknown
          customVoice?: unknown
          modelKind?: unknown
          chatScope?: unknown
          providerTarget?: unknown
          accountId?: unknown
          automation?: unknown
          gitLease?: unknown
        } | null)
    if (!agent && data?.sessionId !== card.sessionId)
      return fail(403, "Wrong chat")
    let saveChat: (() => Promise<ProviderSave>) | undefined
    if (action === "submit" && card.chat) {
      if (
        data?.chatScope !== card.chat.scope ||
        data.providerTarget !== card.url ||
        Object.keys(data).some(
          (k) => !["sessionId", "chatScope", "providerTarget"].includes(k),
        )
      )
        return fail(400, "Review the model and scope in the dashboard")
      if (card.status !== "pending")
        return fail(409, "Request no longer pending")
      const reviewed = await ctx.chat?.review(card.sessionId, card.chat)
      saveChat =
        reviewed && reviewed.revision === row.settingRevision
          ? reviewed.save
          : async () => "refused"
    }
    if (action === "submit" && !(await ctx.valid(card.sessionId)))
      return fail(409, "Chat unavailable")
    // No await between checking and claiming, even for simultaneous tabs.
    if (
      !this.rows.has(card.id) ||
      (card.status !== "pending" &&
        !(card.status === "browser-approved" && action !== "submit")) ||
      Date.now() >= card.expiresAt
    )
      return fail(409, "Request no longer pending")
    if (action !== "submit")
      this.finish(ctx, card, agent ? "cancelled" : "declined")
    else {
      const v = card.vault
      const token = typeof data?.token === "string" ? data.token : undefined
      let saveProvider: (() => Promise<ProviderSave>) | undefined
      if (card.speechLanguage) {
        const { providers } = ctx
        const { settingRevision } = row
        const target = card.speechLanguage
        if (
          !providers ||
          !settingRevision ||
          data?.speechLanguage !== target ||
          Object.keys(data).some(
            (k) => !["sessionId", "speechLanguage"].includes(k),
          )
        )
          return fail(400, "Review the speech language in the dashboard")
        saveProvider = async () =>
          providers.applyLanguage(target, settingRevision)
      } else if (card.provider) {
        // Require an updated dashboard that displayed the exact storage scope.
        const { providers } = ctx
        const { settingRevision } = row
        const { target, modelKind, configured, speaker } = card.provider
        const needsKey = !speaker && (!modelKind || !configured)
        if (
          !providers ||
          !settingRevision ||
          data?.providerTarget !== card.provider.target ||
          data.modelKind !== modelKind ||
          data.speaker !== speaker ||
          (speaker !== "--custom" && data.customVoice !== undefined) ||
          (needsKey
            ? !token ||
              !/^[!-~]{1,4096}$/.test(token) ||
              (card.provider.scope === "voice" && token.length < 20)
            : data.token !== undefined)
        )
          return fail(400, "Invalid provider submission")
        let accountId: string | undefined
        if (card.provider.account) {
          if (
            typeof data.accountId !== "string" ||
            !/^[a-f0-9]{32}$/i.test(data.accountId)
          )
            return fail(400, "Invalid account ID")
          accountId = data.accountId
        } else if (data.accountId !== undefined)
          return fail(400, "Unexpected account ID")
        if (speaker) {
          const custom = data.customVoice
          if (
            speaker === "--custom" &&
            (typeof custom !== "string" ||
              !/^[A-Za-z0-9_.-]{1,256}$/.test(custom))
          )
            return fail(400, "Invalid custom voice ID")
          saveProvider = async () =>
            providers.applySpeaker(
              speaker,
              settingRevision,
              typeof custom === "string" ? custom : undefined,
            )
        } else if (modelKind) {
          saveProvider = async () =>
            providers.applyModel(target, settingRevision, token, accountId)
        } else if (token) {
          saveProvider = () =>
            providers.apply(target, settingRevision, token, accountId)
        } else return fail(400, "Missing provider key")
      } else if (
        !saveChat &&
        (!v || v.mode === "store") &&
        (!token || !/^[A-Za-z0-9._~+/=-]{1,4096}$/.test(token))
      )
        return fail(400, "Invalid token format")
      if (data?.automation !== undefined) {
        if (
          v?.mode !== "store" ||
          v.slot.provider !== "application" ||
          v.slot.binding.expiresAt <= Date.now() ||
          !validGrant(data.automation)
        )
          return fail(400, "Invalid automation scope")
        v.slot.binding.automation = data.automation
        if (data.automation.untilRevoked)
          v.slot.binding.expiresAt = 8640000000000000
      }
      if (data?.gitLease !== undefined) {
        if (!card.git || !validGitLease(data.gitLease, card.git.mode))
          return fail(400, "Invalid git lease scope")
      }
      card.status = "running"
      ctx.changed(card.sessionId)
      let result: Result = "unknown"
      let note: string | undefined
      try {
        if (saveChat) {
          const saved = await saveChat()
          result = saved === "refused" ? "refused" : "accepted"
          note =
            saved === "refused"
              ? "Chat model or settings changed or unavailable. No change made."
              : saved === "pending-sync"
                ? "Default saved. Desktop sync incomplete. Check Settings."
                : card.chat?.scope === "default"
                  ? "Chat default saved. Existing thread pins are unchanged."
                  : "Chat model saved for this conversation."
        } else if (saveProvider) {
          const saved = await saveProvider()
          result = saved === "refused" ? "refused" : "accepted"
          note =
            saved === "refused"
              ? "Provider settings unavailable or changed. Check Settings."
              : saved === "pending-sync"
                ? "Key saved. Desktop sync incomplete. Check Settings before continuing."
                : card.speechLanguage
                  ? "Speech language saved for this account."
                  : card.provider?.speaker
                    ? "Playback voice saved for this account."
                    : card.provider?.modelKind
                      ? "Speech model saved for this account. Provider access has not been tested."
                      : "Provider settings saved. The credential has not been tested."
        } else if (card.plugin) {
          // The write is the operation: the user-typed value goes straight
          // into the plugin's own configuration. It is never dispatched to a
          // URL and never reaches the agent.
          const applied = await ctx.plugins.apply(
            row.owner,
            card.plugin.target,
            token as string,
            { account: card.plugin.account, baseUrl: card.plugin.baseUrl },
          )
          result = applied.result
          note = applied.note
        } else if (card.git) {
          const value =
            v && v.slot.provider === "github" && v.mode === "use" && v.revision
              ? this.vault.apply(userId, v.slot, v.revision, "use")
              : null
          if (typeof value === "string" && v?.revision) {
            const grant = this.gitGrants.issue(
              userId,
              card.git.repo,
              card.git.mode,
              v.revision,
              data?.gitLease as GitLeaseInput | undefined,
            )
            if (grant) {
              result = "accepted"
              card.gitGrant = {
                id: grant.id,
                kind: grant.kind,
                expiresAt: grant.expiresAt,
              }
              const cmds =
                grant.mode === "push" ? "push" : "clone|fetch|pull|ls-remote"
              const scope =
                grant.kind === "lease"
                  ? `lease until ${new Date(grant.expiresAt).toISOString()}`
                  : `one-shot until ${new Date(grant.expiresAt).toISOString()}`
              note = `Git ${grant.mode} authorized for ${grant.repo} (grant ${grant.id}, ${scope}). Run: ob-secret git ${cmds} --grant ${grant.id}`
            } else {
              result = "refused"
              note =
                "Too many active git grants; revoke an existing lease in Keys and try again."
            }
          } else {
            result = "refused"
          }
        } else {
          let address: string | undefined
          if (v?.slot.provider === "application" && v.mode === "use") {
            const ips = await Promise.race([
              this.lookup(new URL(card.url).hostname),
              Bun.sleep(5000).then(() => []),
            ])
            if (
              !ips[0] ||
              !ips.every(publicAddress) ||
              !this.rows.has(card.id)
            ) {
              this.finish(ctx, card, "refused")
              return reply(card)
            }
            address = ips[0]
          }
          const value = v
            ? this.vault.apply(
                userId,
                v.slot,
                v.revision,
                v.mode,
                token,
                v.link,
              )
            : token
          if (value === true && v?.slot.provider === "github") {
            this.gitGrants.purgeOwner(userId)
          }
          result =
            value === true
              ? "accepted"
              : typeof value === "string"
                ? await this.execute(card, value, address)
                : "refused"
        }
      } catch {
        /* never surface a provider or filesystem exception */
      }
      this.finish(ctx, card, result, note)
    }
    return reply(card)
  }
}

export const secretRequests = new SecretRequests()
