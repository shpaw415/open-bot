// Which image a container or an image reference is, by content.
//
// BuildKit gives a fully cached rebuild a new image ID every time, so an ID
// cannot tell "the image changed" from "the image was rebuilt". The content
// is stable: the layer chain (the uncompressed layer digests) plus the image
// configuration (env, cmd, entrypoint, labels). Those are what a recreate
// would reproduce, so they are what "same image" means here. The ID alone is
// not enough either way: two images can share every layer and differ in
// configuration. An unreadable answer is `null`, never a guess.

import { createHash } from "node:crypto"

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

export type RunningContainer = {
  // null when the image it was created from can no longer be read.
  image: ImageIdentity | null
  // docker inspect's `.Created`, an RFC 3339 timestamp.
  created: string
}

// A running container's image and creation time. null when the container is
// missing, not running, or cannot be read.
export function runningContainer(container: string): RunningContainer | null {
  const record = dockerJson(["inspect", "--format", "{{json .}}", container])
  if (!record || typeof record !== "object") return null
  const state = (record as { State?: { Running?: unknown } }).State
  const image = (record as { Image?: unknown }).Image
  const created = (record as { Created?: unknown }).Created
  if (state?.Running !== true) return null
  if (typeof image !== "string" || !image) return null
  if (typeof created !== "string" || !created) return null
  return { image: imageIdentity(image), created }
}

// Whether a sidecar container is there at all. "absent" is docker's own
// "no such container"; anything else that is not a definite running state is
// "unknown", which callers read as "not provably up to date".
export function sidecarState(
  container: string,
): "running" | "absent" | "unknown" {
  const result = Bun.spawnSync(
    ["docker", "inspect", "--format", "{{.State.Running}}", container],
    { stdout: "pipe", stderr: "pipe", timeout: INSPECT_TIMEOUT_MS },
  )
  if (result.exitCode === 0 && result.stdout.toString().trim() === "true")
    return "running"
  if (/no such (object|container)/i.test(result.stderr.toString()))
    return "absent"
  return "unknown"
}

// When a container last started, in epoch milliseconds. null when it is
// missing or unreadable.
export function containerStartedAt(container: string): number | null {
  const result = Bun.spawnSync(
    ["docker", "inspect", "--format", "{{.State.StartedAt}}", container],
    { stdout: "pipe", stderr: "pipe", timeout: INSPECT_TIMEOUT_MS },
  )
  if (result.exitCode !== 0) return null
  const at = epochMillis(result.stdout.toString().trim())
  return at === null ? null : at
}

// Docker's RFC 3339 timestamps carry nanoseconds; Date only needs the
// milliseconds, and the order is what matters.
export function epochMillis(stamp: string): number | null {
  const match = stamp.match(
    /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(\.\d+)?(Z|[+-]\d{2}:\d{2})$/,
  )
  if (!match) return null
  const fraction = match[2]?.slice(1, 4) ?? ""
  const at = Date.parse(`${match[1]}.${fraction.padEnd(3, "0")}${match[3]}`)
  return Number.isNaN(at) ? null : at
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

// Whether a desktop may stay up through an update. It may only when it is
// provably up to date with everything this update can change: every image it
// runs is the built one, and it was created after the control plane that is
// running now started. A desktop created by an earlier control plane may
// carry container arguments (environment, mounts, limits) that the current
// one would give differently, so it is recreated, as every desktop used to be.
export function upToDate(parts: {
  images: SameImage[]
  createdByCurrentControl: boolean | null
}): boolean {
  return parts.createdByCurrentControl === true && allSame(parts.images)
}

// Whether the container was created after the given instant. null when either
// time is unknown.
export function createdAfter(created: string, since: number | null) {
  if (since === null) return null
  const at = epochMillis(created)
  return at === null ? null : at > since
}

export function sha256(content: Uint8Array | string): string {
  return createHash("sha256").update(content).digest("hex")
}
