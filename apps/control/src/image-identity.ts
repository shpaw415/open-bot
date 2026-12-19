// Which image a container or an image reference is, by content.
//
// BuildKit gives a fully cached rebuild a new image ID every time, so an ID
// cannot tell "the image changed" from "the image was rebuilt". The content
// is stable: the layer chain (the uncompressed layer digests) plus the image
// configuration (env, cmd, entrypoint, labels). Those are what a recreate
// would reproduce, so they are what "same image" means here. The ID alone is
// not enough either way: two images can share every layer and differ in
// configuration. An unreadable answer is `null`, never a guess.

export type ImageIdentity = {
  id: string
  layers: string[]
  config: unknown
}

// true: same image. false: a recreate would change what runs. null: unknown.
export type SameImage = boolean | null

export const INSPECT_TIMEOUT_MS = 20_000

function dockerJson(args: string[]): unknown {
  const result = Bun.spawnSync(["docker", ...args], {
    stdout: "pipe",
    stderr: "pipe",
    timeout: INSPECT_TIMEOUT_MS,
  })
  if (result.exitCode !== 0) return null
  try {
    return JSON.parse(result.stdout.toString())
  } catch {
    return null
  }
}

export function identityOf(image: unknown): ImageIdentity | null {
  if (!image || typeof image !== "object") return null
  const record = image as {
    Id?: unknown
    RootFS?: { Layers?: unknown }
    Config?: unknown
  }
  const layers = record.RootFS?.Layers
  if (typeof record.Id !== "string" || !record.Id) return null
  if (!Array.isArray(layers)) return null
  if (!layers.every((layer) => typeof layer === "string")) return null
  if (!record.Config || typeof record.Config !== "object") return null
  return {
    id: record.Id,
    layers: layers as string[],
    config: record.Config,
  }
}

export function imageIdentity(ref: string): ImageIdentity | null {
  return identityOf(
    dockerJson(["image", "inspect", "--format", "{{json .}}", ref]),
  )
}

// The image a container was created from. null when the container is
// missing, not running, or cannot be read.
export function containerImageIdentity(
  container: string,
): ImageIdentity | null {
  const record = dockerJson(["inspect", "--format", "{{json .}}", container])
  if (!record || typeof record !== "object") return null
  const state = (record as { State?: { Running?: unknown } }).State
  const image = (record as { Image?: unknown }).Image
  if (state?.Running !== true || typeof image !== "string" || !image)
    return null
  return imageIdentity(image)
}

export function sameImage(
  built: ImageIdentity | null,
  running: ImageIdentity | null,
): SameImage {
  if (!built || !running) return null
  if (built.id === running.id) return true
  if (built.layers.length !== running.layers.length) return false
  if (built.layers.some((layer, index) => layer !== running.layers[index]))
    return false
  return JSON.stringify(built.config) === JSON.stringify(running.config)
}

// Something is kept running only when every part is provably on its built
// image: one "different" or one unreadable answer restarts it.
export function allSame(verdicts: SameImage[]): boolean {
  return verdicts.length > 0 && verdicts.every((verdict) => verdict === true)
}
