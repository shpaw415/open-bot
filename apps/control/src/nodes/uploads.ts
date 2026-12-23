import { createHash } from "node:crypto"
import {
  type AgentUpload,
  inlineJoinedFile,
  MAX_JOIN_BYTES,
  MAX_JOIN_FILES,
  prepareJoinedPrompt,
  safeJoinName,
} from "../join-file"
import { unavailable } from "./protocol"
import type { desktopRoutes } from "./routes"

// The daemon echoes inline parts over the 1 MiB event channel. Leave
// headroom for base64 padding, the message envelope and event metadata.
const maxInlineBytes = 640 * 1024
export const maxPromptBytes =
  49152 + 4 * (Math.ceil(maxInlineBytes / 3) + MAX_JOIN_FILES - 1)

export type Attachment = {
  filename: string
  mime: string
  size: number
  sha256: string
}

export function attachmentApproval(files: readonly Attachment[]) {
  if (!Array.isArray(files) || files.length > MAX_JOIN_FILES)
    throw unavailable()
  let total = 0
  let inline = 0
  let encoded = 0
  const approved: Attachment[] = []
  for (const { filename, mime, size, sha256 } of files) {
    if (
      typeof filename !== "string" ||
      filename !== safeJoinName(filename) ||
      typeof mime !== "string" ||
      !/^[a-z0-9][a-z0-9.+-]{0,63}\/[a-z0-9][a-z0-9.+_-]{0,127}$/.test(mime) ||
      mime === "image/jpg" ||
      !Number.isSafeInteger(size) ||
      size <= 0 ||
      total + size > MAX_JOIN_BYTES ||
      typeof sha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(sha256)
    )
      throw unavailable()
    total += size
    if (inlineJoinedFile(mime)) inline += size
    if (inline > maxInlineBytes) throw unavailable()
    encoded += Math.ceil(size / 3) * 4
    approved.push({ filename, mime, size, sha256 })
  }
  return { approved, encoded }
}

type Approval = ReturnType<typeof attachmentApproval>
export type Upload = AgentUpload & { sha256: string }

export function joinedTurn(parts: unknown[], { approved }: Approval) {
  const urls: string[] = []
  for (const [i, file] of approved.entries()) {
    const part = parts[i]
    const prefix = `data:${file.mime};base64,`
    if (
      !part ||
      typeof part !== "object" ||
      Object.keys(part).length !== 4 ||
      !("type" in part && part.type === "file") ||
      !("filename" in part && part.filename === file.filename) ||
      !("mime" in part && part.mime === file.mime) ||
      !(
        "url" in part &&
        typeof part.url === "string" &&
        part.url.startsWith(prefix) &&
        part.url.length === prefix.length + Math.ceil(file.size / 3) * 4
      )
    )
      return null
    urls.push(part.url)
  }
  const { body, uploads } = prepareJoinedPrompt({ parts })
  const batch: Upload[] = []
  for (const [i, file] of approved.entries()) {
    const upload = uploads[i]
    if (
      !upload ||
      upload.bytes.length !== file.size ||
      createHash("sha256").update(upload.bytes).digest("hex") !== file.sha256 ||
      urls[i] !==
        `data:${file.mime};base64,${Buffer.from(upload.bytes).toString("base64")}`
    )
      return null
    batch.push({ ...upload, sha256: file.sha256 })
  }
  return { parts: body.parts, batch }
}

type Stream = Awaited<ReturnType<ReturnType<typeof desktopRoutes>["open"]>>

export async function writeUploads(
  stream: Stream,
  batch: Upload[],
  signal: AbortSignal,
  current: () => boolean,
) {
  function check() {
    if (signal.aborted || !current()) throw unavailable()
  }
  const manifest = batch.map(({ path, bytes, sha256 }) => [
    path.slice(path.lastIndexOf("/") + 1),
    bytes.length,
    sha256,
  ])
  check()
  await stream.write(Buffer.from(`${JSON.stringify(manifest)}\n`))
  for (const { bytes } of batch) {
    for (let start = 0; start < bytes.length; start += 65536) {
      check()
      await stream.write(bytes.subarray(start, start + 65536))
    }
  }
  check()
  await stream.write(Buffer.from("!"))
  const ack = Buffer.from("OK\n")
  let offset = 0
  for (;;) {
    const chunk = await stream.read()
    check()
    if (!chunk) break
    if (!ack.subarray(offset, offset + chunk.length).equals(chunk))
      throw unavailable()
    offset += chunk.length
  }
  if (offset !== ack.length) throw unavailable()
}
