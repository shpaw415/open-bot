import { resolve4 } from "node:dns/promises"
import type { PluginProvider } from "@open-bot/plugin-kit"
import { publicAddress } from "./secret-requests"

export class ProviderRefusal extends Error {
  constructor(readonly status: number, readonly retryAfterMs?: number) {
    super("Provider refused request")
  }
}

export function checkProviderHeaders(headers: string, now = Date.now()) {
  const [line, ...fields] = headers.split("\r\n")
  const match = /^HTTP\/1\.[01] (\d{3})(?: |$)/.exec(line)
  if (!match) throw Error("Malformed response")
  const status = Number(match[1])
  if (status === 200) return
  const value = fields.find(f => /^retry-after:/i.test(f))?.slice(12).trim()
  const delay = !value ? NaN : /^\d+$/.test(value) ? Number(value) * 1000 :
    value.endsWith("GMT") ? Date.parse(value) - now : NaN
  throw new ProviderRefusal(status, Number.isFinite(delay) && delay >= 0 ? delay : undefined)
}

export const wires = {
  cli: { path: "chat/completions", npm: "@ai-sdk/openai-compatible" },
  acp: { path: "chat/completions", npm: "@ai-sdk/openai-compatible" },
  adapter: { path: "chat/completions", npm: "@ai-sdk/openai-compatible" },
  "openai-compatible": { path: "chat/completions", npm: "@ai-sdk/openai-compatible" },
  "anthropic-messages": { path: "messages", npm: "@ai-sdk/anthropic" },
  "openai-responses": { path: "responses", npm: "@ai-sdk/openai" },
} satisfies Record<PluginProvider["protocol"], { path: string; npm: string }>

export async function providerAddress(host: string, lookup: (host: string) => Promise<string[]> = resolve4) {
  const ips = await Promise.race([
    lookup(host),
    Bun.sleep(4000).then(() => [] as string[]),
  ])
  if (!ips.length || !ips.every(publicAddress)) throw Error("unsafe destination")
  return ips[0]
}

// Pin the checked address, preserving SNI and certificate verification. Never
// inherit proxy, curlrc or tracing settings. Secrets and prompts ride stdin.
export async function providerRequest(base: string, key: string, body: object | null,
  probe: boolean, current: () => boolean, signal: AbortSignal,
  protocol: PluginProvider["protocol"] = "openai-compatible",
  options?: { header?: string; discovery?: string }) {
  if (protocol === "cli" || protocol === "acp") throw Error("Desktop runtime required")
  const host = new URL(base).hostname
  const ip = await providerAddress(host)
  const multipart = body instanceof FormData ? new Response(body) : null
  const data = multipart ? await multipart.blob() : new Blob([body ? JSON.stringify(body) : ""])
  const type = multipart?.headers.get("content-type") ?? "application/json"
  if (data.size > (multipart ? 26_300_000 : 16_000_000) || !current() || signal.aborted) throw Error("unavailable")
  // Read just the header in the shell; leave the JSON on stdin for curl.
  // A separate header descriptor keeps the key off argv and avoids curl's
  // config line length limit on large image prompts.
  const anthropic = protocol === "anthropic-messages"
  if (options?.header && !/^x-[a-z0-9-]{1,40}-key$/.test(options.header)) throw Error()
  if (options?.discovery && !/^\/[a-zA-Z0-9_-]{1,64}$/.test(options.discovery)) throw Error()
  const header = options?.header ? options.header + ": " : anthropic ? "x-api-key: " : "Authorization: Bearer "
  const input = `${key ? header + key : ""}\n`
  const proc = Bun.spawn(["sh", "-c", `IFS= read -r header || exit 1
if [ -n "$header" ]; then
  exec curl -q -H @/dev/fd/3 "$@" 3<<EOF
$header
EOF
fi
exec curl -q "$@"`, "provider", "-sNi", "--http1.1", "--noproxy", "*",
    "--connect-timeout", "5", "--max-time", probe ? "15" : "180",
    "--resolve", `${host}:443:${ip}`, "--proto", "=https", "-H", "Expect:",
    "-H", `Content-Type: ${type}`, ...(body ? ["--data-binary", "@-"] : []),
    ...(anthropic ? ["-H", "anthropic-version: 2023-06-01"] : []),
    protocol === "adapter" ? base : base + (body ? "/" + wires[protocol].path : options?.discovery ?? "/models")], {
    env: { PATH: process.env.PATH }, stdin: new Blob([input,data]), stdout: "pipe", stderr: "ignore",
  })
  const kill = () => proc.kill()
  signal.addEventListener("abort", kill, { once: true })
  void proc.exited.then(() => signal.removeEventListener("abort", kill))
  const reader = proc.stdout.getReader()
  // Catalogs include model cards and pricing; OpenRouter alone exceeds 900 KB.
  let remaining = body === null ? 4_000_000 : probe ? 512_000 : 16_000_000
  let buffer = Buffer.alloc(0) as Buffer
  async function more() {
    const { value, done } = await reader.read()
    if (done) {
      if (await proc.exited !== 0) throw Error("transfer failed")
      return false
    }
    remaining -= value.length
    if (remaining < 0) throw Error("response too large")
    buffer = Buffer.concat([buffer, value])
    return true
  }
  try {
    while (!buffer.includes("\r\n\r\n")) {
      if (buffer.length > 32768 || !await more()) throw Error("bad headers")
    }
    const end = buffer.indexOf("\r\n\r\n")
    if (end > 32768) throw Error("bad headers")
    checkProviderHeaders(buffer.toString("latin1", 0, end))
    buffer = buffer.subarray(end + 4)
    // Keep enough overlap to catch a reflected bearer across chunk boundaries.
    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          while (buffer.length <= key.length && await more()) {}
          if (key && buffer.includes(key)) throw Error("reflected key")
          const n = buffer.length > key.length ? buffer.length - key.length : buffer.length
          if (!n) return controller.close()
          controller.enqueue(buffer.subarray(0, n))
          buffer = buffer.subarray(n)
        } catch {
          kill()
          controller.error(Error("provider unavailable"))
        }
      },
      cancel: kill,
    })
  } catch (error) {
    kill()
    if (error instanceof ProviderRefusal) throw error
    throw Error("provider unavailable")
  }
}
