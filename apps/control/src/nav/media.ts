import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { type CdpSocket, evaluate } from "./cdp"

function save(dir: string, name: string, record: unknown) {
  mkdirSync(dir, { recursive: true })
  const file = join(dir, name)
  const temp = `${file}.${crypto.randomUUID()}`
  writeFileSync(temp, JSON.stringify(record), { mode: 0o600 })
  renameSync(temp, file)
}

export async function requestMedia(
  dir: string,
  target: string,
  epoch: string,
  scheme: string,
) {
  const id = crypto.randomUUID()
  save(dir, "media.json", { id, target, epoch, scheme })
  const deadline = Date.now() + 6000
  while (Date.now() < deadline) {
    await Bun.sleep(100)
    let answer
    try {
      answer = JSON.parse(readFileSync(join(dir, "media-result.json"), "utf8"))
    } catch {
      continue
    }
    if (answer?.id !== id) continue
    if (!answer.applied)
      throw new Error("browser did not confirm the requested color scheme")
    return answer
  }
  throw new Error("color scheme unconfirmed: check the active tab and recorder")
}

export function readActiveMediaScheme(
  dir: string,
  target: string,
  epoch: string,
): "auto" | "dark" | "light" | null {
  try {
    const req = JSON.parse(readFileSync(join(dir, "media.json"), "utf8"))
    if (
      req?.epoch === epoch &&
      req?.target === target &&
      (req.scheme === "auto" || req.scheme === "dark" || req.scheme === "light")
    ) {
      return req.scheme
    }
  } catch {}
  return null
}

export async function applyEmulatedMediaToSession(
  socket: CdpSocket,
  scheme: "auto" | "dark" | "light",
  sessionId?: string,
) {
  await socket
    .call(
      "Emulation.setEmulatedMedia",
      {
        features:
          scheme === "auto"
            ? []
            : [{ name: "prefers-color-scheme", value: scheme }],
      },
      sessionId ? { sessionId } : undefined,
    )
    .catch(() => undefined)
}

// The recorder owns the override. A new socket replays only a request for
// this browser and tab. A matching old result cannot acknowledge a new call.
export async function syncMedia(
  socket: CdpSocket,
  dir: string,
  target: string,
  epoch: string,
  last: string,
  childSessions?: Iterable<string>,
) {
  let req
  try {
    req = JSON.parse(readFileSync(join(dir, "media.json"), "utf8"))
  } catch {
    return last
  }
  if (
    !req?.id ||
    req.id === last ||
    req.epoch !== epoch ||
    req.target !== target ||
    !["auto", "dark", "light"].includes(req.scheme)
  )
    return last
  const { scheme, id } = req
  let observed: unknown = null
  try {
    await socket.call("Emulation.setEmulatedMedia", {
      features:
        scheme === "auto"
          ? []
          : [{ name: "prefers-color-scheme", value: scheme }],
    })
    if (childSessions) {
      for (const sid of childSessions) {
        await applyEmulatedMediaToSession(socket, scheme, sid)
      }
    }
    observed = await evaluate(
      socket,
      `matchMedia('(prefers-color-scheme: dark)').matches?'dark':matchMedia('(prefers-color-scheme: light)').matches?'light':null`,
    )
  } catch {
    /* CDP refused the command or the renderer was unavailable */
  }
  const applied =
    (observed === "light" || observed === "dark") &&
    (scheme === "auto" || scheme === observed)
  save(dir, "media-result.json", {
    id,
    target,
    requested: scheme,
    observed,
    applied,
  })
  return id
}
