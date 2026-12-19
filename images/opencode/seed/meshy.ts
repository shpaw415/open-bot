import { extname } from "node:path"
import { controlOrigin } from "./plugin-media"

type Input = Record<string, unknown>
const core = [
  "text-to-3d", "image-to-3d", "multi-image-to-3d", "retexture", "remesh", "convert",
  "resize", "uv-unwrap", "model-edit", "rigging", "rigging/check", "animations",
  "text-to-motion", "video-to-motion", "text-to-image", "image-to-image",
  "print/multi-color", "print/analyze", "print/repair", "print/split", "relief",
]
const lab = ["keychain", "fridge-magnet", "figure", "vinyl-figure", "brick-figure",
  "lamp", "keycap", "fidget-pixel"].flatMap(product =>
    ["prototype", "build"].map(stage => "creative-lab/" + product + "/v1/" + stage))
lab.push("creative-lab/fidget-collapsible/v1")
const operations = [...core, ...lab]
const usage = `gen-3d meshy OPERATION --input JSON [--quote | --max-credits N | --direct] [-o file]
gen-3d meshy catalog | library [--input JSON] | list | status ID | resume ID | download ID -o file
gen-3d meshy delete ID --confirm ID | balance --direct | usage --direct
Use @file for JSON or for file inputs such as {"image_url":"@owl.png"}.
--asset model_urls.glb selects an output. --direct uses your configured Meshy key.
For local Creative Lab status or download include --operation OPERATION.
${operations.join(" ")}`

const mime: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp",
  ".glb": "model/gltf-binary", ".gltf": "model/gltf+json", ".mp4": "video/mp4",
  ".mov": "video/quicktime", ".avi": "video/x-msvideo",
}

async function inline(value: unknown) {
  if (typeof value !== "string" || !value.startsWith("@")) return value
  const file = Bun.file(value.slice(1))
  const type = mime[extname(value).toLowerCase()]
  if (!type || !file.size || file.size > 12 * 1024 * 1024) throw Error("Missing, unsupported or oversized Meshy input")
  return "data:" + type + ";base64," + Buffer.from(await file.arrayBuffer()).toString("base64")
}

async function fields(arg: string): Promise<Input> {
  let input
  try {
    input = JSON.parse(arg.startsWith("@") ? await Bun.file(arg.slice(1)).text() : arg)
  } catch {
    throw Error("Expected a JSON object or @input.json")
  }
  if (!input || typeof input !== "object" || Array.isArray(input)) throw Error("Expected a JSON object")
  for (const [key, value] of Object.entries(input)) {
    if (key.endsWith("_url")) input[key] = await inline(value)
    if (key.endsWith("_urls") && Array.isArray(value)) input[key] = await Promise.all(value.map(inline))
  }
  return input
}

async function managed(body: Input, requestId: string) {
  const { OPEN_BOT_CONTROL_URL: base, OPEN_BOT_LLM_TOKEN: token, OPEN_BOT_LLM_URL: llm } = process.env
  if (!base && !token && !llm) return null
  if (!base || !token || !controlOrigin(base) || (llm && llm !== base + "/llm/v1"))
    throw Error("Invalid desktop control connection")
  const res = await fetch(base + "/llm/v1/meshy", {
    method: "POST", redirect: "error", proxy: "", signal: AbortSignal.timeout(50_000),
    headers: { authorization: "Bearer " + token, "content-type": "application/json", "idempotency-key": requestId },
    body: JSON.stringify(body),
  })
  if (res.status === 204 && res.headers.get("x-open-bot-meshy") === "local") return null
  if (!res.ok) throw Error("Managed Meshy request failed (" + res.status + "). Check selection, quote and task ID.")
  return res.json()
}

async function local(key: string, operation: string, action: string, id: string, input: Input) {
  const creative = lab.includes(operation)
  if (action === "catalog") return { operations }
  if (action === "quote") throw Error("Managed quotes require Open-bot AI. Check your Meshy account pricing.")
  if (creative && action === "delete") throw Error("Creative Lab does not support deletion")
  const task = creative ? operation : "v2/tasks"
  const path = action === "balance" ? "v2/balance" : action === "usage" ? "v2/usage/tasks"
    : action === "library" ? "v2/animations/library?" + new URLSearchParams(input as Record<string, string>)
    : action === "create" ? (creative ? operation : "v2/" + operation)
    : task + (id ? "/" + id : "")
  const res = await fetch("https://api.meshy.ai/openapi/" + path, {
    method: action === "create" ? "POST" : action === "delete" ? "DELETE" : "GET",
    redirect: "error", signal: AbortSignal.timeout(45_000),
    headers: { authorization: "Bearer " + key, "content-type": "application/json" },
    body: action === "create" ? JSON.stringify(input) : undefined,
  })
  if (!res.ok) throw Error("Meshy request failed (" + res.status + ")")
  if (action === "delete") return { deleted: id }
  const data = await res.json()
  if (action === "create") return { id: data.id ?? data.result, status: data.status ?? "PENDING" }
  if (creative && action === "get") return { id, status: data.status, output: data }
  return data
}

// Results are short-lived signed assets. Refresh the task before downloading
// and never send either account's credentials to the CDN.
async function save(output: Input, name: string, path: string) {
  let value: unknown = output
  for (const part of name.split(".")) {
    if (!value || typeof value !== "object" || !Object.hasOwn(value, part)) throw Error("No such Meshy asset")
    value = (value as Input)[part]
  }
  if (typeof value !== "string") throw Error("Expected an asset URL")
  const url = new URL(value)
  if (url.origin !== "https://assets.meshy.ai" || url.username || url.password) throw Error("Unexpected asset host")
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(120_000) })
  if (!response.ok || !response.body) throw Error("Asset download failed")
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.length
    if (size > 100 * 1024 * 1024) throw Error("Asset exceeds 100 MiB")
    chunks.push(chunk)
  }
  if (!size) throw Error("Empty asset")
  const bytes = Buffer.concat(chunks)
  if (extname(path).toLowerCase() === ".glb") {
    if (size < 20 || bytes.toString("ascii", 0, 4) !== "glTF" || bytes.readUInt32LE(4) !== 2 ||
        bytes.readUInt32LE(8) !== size || bytes.toString("ascii", 16, 20) !== "JSON") throw Error("Invalid GLB")
    const end = 20 + bytes.readUInt32LE(12)
    if (end > size || end % 4) throw Error("Invalid GLB")
    const gltf = JSON.parse(bytes.toString("utf8", 20, end), (key, val) => {
      if (key === "uri" && (typeof val !== "string" || !val.startsWith("data:"))) throw Error("External GLB resource")
      return val
    })
    if (gltf?.asset?.version !== "2.0") throw Error("Invalid GLB version")
  }
  await Bun.write(path, bytes)
  console.log("saved " + path)
}

export async function meshCommand(args: string[], key?: string) {
  if (!args.length || args.some(a => ["-h", "--help"].includes(a))) return console.log(usage)
  const [command, ...params] = args
  const existing = ["status", "resume", "download", "delete"].includes(command)
  let id = existing ? params.shift() || "" : ""
  const flags = new Map<string, string>()
  while (params.length) {
    const flag = params.shift()!
    if (flags.has(flag)) throw Error("Repeated option " + flag)
    if (flag === "--direct" || flag === "--quote") flags.set(flag, "true")
    else if (["--input", "--asset", "--max-credits", "--confirm", "--operation", "--request-id", "-o"].includes(flag)
      && params[0] && !params[0].startsWith("-")) flags.set(flag, params.shift()!)
    else throw Error(usage)
  }
  const operation = existing ? flags.get("--operation") || "" : command
  const create = operations.includes(command)
  const validId = (s: string) => /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(s)
  if ((!existing && !create && !["library", "list", "catalog", "usage", "balance"].includes(command)) ||
      (existing && (!validId(id) || (operation && !operations.includes(operation)))) ||
      (command === "delete" && flags.get("--confirm") !== id) ||
      (command === "download" && !flags.has("-o")) || (flags.has("--quote") && !create)) throw Error(usage)
  const direct = flags.has("--direct")
  const maxCredits = Number(flags.get("--max-credits"))
  if (!direct && ["balance", "usage"].includes(command)) throw Error("Use --direct for your personal Meshy account")
  const quote = flags.has("--quote") || (!direct && !flags.has("--max-credits"))
  if (direct && (!key || flags.has("--max-credits"))) throw Error("Select a personal Meshy key to use --direct")
  if (create && !direct && !quote && (!Number.isFinite(maxCredits) || maxCredits < 0)) throw Error("Invalid credit limit")
  const input = await fields(flags.get("--input") || "{}")
  if (operation.endsWith("-to-3d") && !input.mode && input.should_texture !== false)
    input.texture_model ??= "meshy-7"
  const requestId = flags.get("--request-id") ?? crypto.randomUUID()
  const call = async (action: string) => {
    const payload = { action, id, operation, input: action === "get" ? {} : input, maxCredits, confirm: flags.get("--confirm") }
    // Verify selection without sending a generation to the wrong billing account.
    const response = await managed(direct ? { action: "catalog" } : payload, requestId)
    if (!direct && response) return response
    if (!direct || !key || response !== null) throw Error("Check Meshy provider selection and --direct")
    return local(key, operation, action, id, input)
  }
  if (create && !quote) console.error("Request ID " + requestId)
  const action = create ? (quote ? "quote" : "create") : existing && command !== "delete" ? "get" : command
  let result = await call(action)
  const out = flags.get("-o")
  if (action === "create") {
    id = result.id
    if (!validId(id)) throw Error("Missing task ID")
    console.error("Meshy task " + id)
  }
  if (command === "resume" || (out && action === "create")) {
    const deadline = Date.now() + 15 * 60_000
    if (action === "create") result = await call("get")
    while (["PENDING", "IN_PROGRESS"].includes(result.status)) {
      if (Date.now() > deadline) throw Error("Resume task " + id + " later")
      await Bun.sleep(7500)
      result = await call("get")
    }
  }
  if (out && (action === "create" || action === "get")) {
    if (result.status !== "SUCCEEDED") throw Error("Task " + id + " is " + result.status)
    return save(result.output, flags.get("--asset") || "model_urls.glb", out)
  }
  // Omit large inputs and signed links from logs. Preserve the asset keys for --asset.
  console.log(JSON.stringify(result, (k, v) => k === "input" ? undefined :
    typeof v === "string" && /^(https?:|data:)/.test(v) ? "[asset]" : v, 2))
}
