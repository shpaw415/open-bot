type Kind = "image" | "video" | "model3d"

const formats = {
  image: new Map([["image/png", "png"], ["image/jpeg", "jpg"], ["image/webp", "webp"]]),
  video: new Map([["video/mp4", "mp4"]]),
  model3d: new Map([["model/gltf-binary", "glb"]]),
}

// Match controlBase's Docker service or local bridge, never an arbitrary provider URL.
export function controlOrigin(base: string) {
  const url = new URL(base)
  if (url.origin !== base || url.protocol !== "http:") return false
  if (url.hostname === "127.0.0.1") return true
  return url.port === "8787" && /^(open-bot|10\.\d+\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|192\.168\.\d+\.\d+)$/.test(url.hostname)
}

export async function generatePluginMedia(kind: Kind, prompt: string, edit?: { image: string; mask?: string }) {
  const base = process.env.OPEN_BOT_CONTROL_URL
  const token = process.env.OPEN_BOT_LLM_TOKEN
  // Standalone invocations outside a desktop have no control plane.
  const llm = process.env.OPEN_BOT_LLM_URL
  if (base === undefined && token === undefined && llm === undefined) return null
  try {
    if (!base || !token || !controlOrigin(base)) throw Error()
    if (llm !== undefined && llm !== `${base}/llm/v1`) throw Error()
    const res = await fetch(`${base}/llm/v1/plugin-media/${kind}`, {
      method: "POST", redirect: "error", proxy: "", signal: AbortSignal.timeout(550_000),
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ prompt, ...edit }),
    })
    if (res.status === 204 && res.headers.get("x-open-bot-media") === "fallback") return null
    const ext = formats[kind].get(res.headers.get("content-type") ?? "")
    if (res.status !== 200 || !ext) throw Error()
    const bytes = new Uint8Array(await res.arrayBuffer())
    if (!bytes.length) throw Error()
    return { bytes, ext }
  } catch {
    console.error(`plugin ${kind} generation failed; check the control connection and provider selection`)
    process.exit(1)
  }
}
