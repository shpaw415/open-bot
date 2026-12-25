import { createHash } from "node:crypto"
import { unavailable } from "./protocol"
import type { ProjectFile } from "./team-grant"

export const fileLimit = 8192

export function matchesFile(bytes: Uint8Array, file: ProjectFile) {
  return (
    bytes.length > 0 &&
    bytes.length <= fileLimit &&
    createHash("sha256").update(bytes).digest("hex") === file.sha256
  )
}

// The forced command accepts only a grant index. One request per renewal,
// with no second dispatch until the first reply (even on cancellation).
export function teamFiles(
  files: readonly ProjectFile[],
  lifetime: AbortSignal,
) {
  type Read = {
    index: number
    current: () => void
    result: ReturnType<typeof Promise.withResolvers<string>>
    sent: boolean
  }
  let pending: Read | undefined
  async function read(
    projectId: string,
    name: string,
    signal: AbortSignal,
    authorize: () => void,
  ) {
    const index = files.findIndex(
      (file) => file.projectId === projectId && file.name === name,
    )
    if (index < 0 || pending) throw unavailable()
    const operation = AbortSignal.any([signal, lifetime])
    function current() {
      if (operation.aborted) throw unavailable()
      authorize()
      if (operation.aborted) throw unavailable()
    }
    current()
    const result = Promise.withResolvers<string>()
    const request: Read = { index, current, result, sent: false }
    pending = request
    function cancel() {
      if (pending === request && !request.sent) pending = undefined
      result.reject(unavailable())
    }
    operation.addEventListener("abort", cancel, { once: true })
    try {
      const text = await result.promise
      current()
      return text
    } finally {
      operation.removeEventListener("abort", cancel)
    }
  }
  function exchange(report?: string) {
    const request = pending
    if (Boolean(request?.sent) !== (report !== undefined)) throw unavailable()
    if (!request) return "-"
    try {
      request.current()
      if (report === undefined) {
        request.sent = true
        return String(request.index)
      }
      const bytes = Buffer.from(report, "base64")
      if (
        bytes.toString("base64") !== report ||
        !matchesFile(bytes, files[request.index])
      )
        throw unavailable()
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
      if (!text || /[\p{Cc}]/u.test(text.replaceAll(/[\r\n\t]/g, "")))
        throw unavailable()
      request.result.resolve(text)
    } catch {
      request.result.reject(unavailable())
    }
    pending = undefined
    return "-"
  }
  return {
    read,
    exchange,
    names: (id: string) =>
      files.filter((file) => file.projectId === id).map((file) => file.name),
  }
}
