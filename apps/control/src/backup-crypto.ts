import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  scryptSync,
} from "node:crypto"
import {
  closeSync,
  createReadStream,
  openSync,
  readSync,
  writeSync,
} from "node:fs"
import { gunzipSync } from "node:zlib"

const MAGIC = Buffer.from("OBENC1\0\0", "ascii")
const SALT_LEN = 16
const IV_LEN = 12
const TAG_LEN = 16
const FRAME_HEADER_LEN = 5 // uint32be length + uint8 flags
const FLAG_FINAL = 1
const CHUNK_SIZE = 64 * 1024
const HEADER_LEN = MAGIC.length + SALT_LEN + IV_LEN
const SCRYPT_OPTIONS = { N: 16384, r: 8, p: 1 } as const
export const DEFAULT_MAX_GUNZIP_BYTES = 512 * 1024 * 1024

function deriveKey(passphrase: string, salt: Buffer): Buffer {
  if (!passphrase) throw new Error("Backup encryption passphrase is required")
  return scryptSync(passphrase, salt, 32, SCRYPT_OPTIONS)
}

function chunkIv(baseIv: Buffer, index: bigint): Buffer {
  const iv = Buffer.from(baseIv)
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(index, 0)
  for (let i = 0; i < 8; i += 1) {
    iv[IV_LEN - 8 + i] ^= counter[i]
  }
  return iv
}

function chunkAad(index: bigint, isFinal: boolean): Buffer {
  const aad = Buffer.alloc(9)
  aad.writeBigUInt64BE(index, 0)
  aad[8] = isFinal ? FLAG_FINAL : 0
  return aad
}

function encryptChunk(
  key: Buffer,
  baseIv: Buffer,
  index: bigint,
  plain: Uint8Array,
  isFinal: boolean,
): Buffer {
  const cipher = createCipheriv("aes-256-gcm", key, chunkIv(baseIv, index))
  cipher.setAAD(chunkAad(index, isFinal))
  const enc = Buffer.concat([cipher.update(plain), cipher.final()])
  const tag = cipher.getAuthTag()
  const header = Buffer.alloc(FRAME_HEADER_LEN)
  header.writeUInt32BE(enc.length, 0)
  header[4] = isFinal ? FLAG_FINAL : 0
  return Buffer.concat([header, enc, tag])
}

function decryptChunk(
  key: Buffer,
  baseIv: Buffer,
  index: bigint,
  ciphertext: Buffer,
  tag: Buffer,
  isFinal: boolean,
): Buffer {
  const decipher = createDecipheriv("aes-256-gcm", key, chunkIv(baseIv, index))
  decipher.setAAD(chunkAad(index, isFinal))
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(ciphertext), decipher.final()])
}

export function isEncryptedBuffer(data: Uint8Array): boolean {
  if (data.length < MAGIC.length) return false
  for (let i = 0; i < MAGIC.length; i += 1) {
    if (data[i] !== MAGIC[i]) return false
  }
  return true
}

export function isEncryptedFile(filePath: string): boolean {
  const fd = openSync(filePath, "r")
  try {
    const buf = Buffer.alloc(MAGIC.length)
    const read = readSync(fd, buf, 0, MAGIC.length, 0)
    return read === MAGIC.length && isEncryptedBuffer(buf)
  } finally {
    closeSync(fd)
  }
}

export function encryptBuffer(
  plaintext: Uint8Array,
  passphrase: string,
): Buffer {
  const salt = randomBytes(SALT_LEN)
  const baseIv = randomBytes(IV_LEN)
  const key = deriveKey(passphrase, salt)
  const parts: Buffer[] = [MAGIC, salt, baseIv]
  let offset = 0
  let index = 0n
  if (plaintext.length === 0) {
    parts.push(encryptChunk(key, baseIv, 0n, Buffer.alloc(0), true))
    return Buffer.concat(parts)
  }
  while (offset < plaintext.length) {
    const end = Math.min(offset + CHUNK_SIZE, plaintext.length)
    const isFinal = end === plaintext.length
    parts.push(
      encryptChunk(
        key,
        baseIv,
        index,
        plaintext.subarray(offset, end),
        isFinal,
      ),
    )
    offset = end
    index += 1n
  }
  return Buffer.concat(parts)
}

export function decryptBuffer(
  ciphertext: Uint8Array,
  passphrase: string,
  maxBytes = DEFAULT_MAX_GUNZIP_BYTES,
): Buffer {
  const buf = Buffer.isBuffer(ciphertext) ? ciphertext : Buffer.from(ciphertext)
  if (buf.length < HEADER_LEN || !isEncryptedBuffer(buf)) {
    throw new Error("Invalid encrypted backup header")
  }
  const salt = buf.subarray(MAGIC.length, MAGIC.length + SALT_LEN)
  const baseIv = buf.subarray(MAGIC.length + SALT_LEN, HEADER_LEN)
  const key = deriveKey(passphrase, salt)
  let offset = HEADER_LEN
  let index = 0n
  let totalPlain = 0
  let sawFinal = false
  const out: Buffer[] = []
  while (offset < buf.length) {
    if (sawFinal) throw new Error("Trailing data after encrypted backup stream")
    if (offset + FRAME_HEADER_LEN > buf.length) {
      throw new Error("Truncated encrypted backup frame")
    }
    const len = buf.readUInt32BE(offset)
    const flags = buf[offset + 4]
    if (flags !== 0 && flags !== FLAG_FINAL) {
      throw new Error("Invalid encrypted backup frame flags")
    }
    if (len > CHUNK_SIZE * 2) {
      throw new Error("Encrypted backup frame exceeds maximum size")
    }
    offset += FRAME_HEADER_LEN
    if (offset + len + TAG_LEN > buf.length) {
      throw new Error("Truncated encrypted backup payload")
    }
    const body = buf.subarray(offset, offset + len)
    const tag = buf.subarray(offset + len, offset + len + TAG_LEN)
    offset += len + TAG_LEN
    const isFinal = flags === FLAG_FINAL
    let plain: Buffer
    try {
      plain = decryptChunk(key, baseIv, index, body, tag, isFinal)
    } catch {
      throw new Error(
        "Backup decryption failed (wrong passphrase or tampered archive)",
      )
    }
    totalPlain += plain.length
    if (totalPlain > maxBytes) {
      throw new Error("Decrypted backup exceeds maximum allowed size")
    }
    out.push(plain)
    index += 1n
    if (isFinal) sawFinal = true
  }
  if (!sawFinal)
    throw new Error("Truncated encrypted backup (missing final frame)")
  return Buffer.concat(out)
}

function writeAllSync(fd: number, chunk: Buffer) {
  let offset = 0
  while (offset < chunk.length) {
    const written = writeSync(fd, chunk, offset, chunk.length - offset)
    if (written <= 0) throw new Error("Short write while saving backup file")
    offset += written
  }
}

/** Stream readable bytes directly to disk while computing SHA-256 (optional AES-256-GCM encryption). */
export async function streamToFileWithHash(
  readable: ReadableStream<Uint8Array>,
  destPath: string,
  passphrase?: string | null,
): Promise<{ bytes: number; sha256: string }> {
  const hash = createHash("sha256")
  let bytes = 0
  const fd = openSync(destPath, "w", 0o600)
  const writeOut = (chunk: Buffer) => {
    if (chunk.length === 0) return
    writeAllSync(fd, chunk)
    hash.update(chunk)
    bytes += chunk.length
  }

  const reader = readable.getReader()
  try {
    if (!passphrase) {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (value && value.byteLength > 0) {
          writeOut(
            Buffer.from(value.buffer, value.byteOffset, value.byteLength),
          )
        }
      }
      return { bytes, sha256: hash.digest("hex") }
    }

    const salt = randomBytes(SALT_LEN)
    const baseIv = randomBytes(IV_LEN)
    const key = deriveKey(passphrase, salt)
    writeOut(Buffer.concat([MAGIC, salt, baseIv]))

    let pending: Buffer = Buffer.alloc(0)
    let index = 0n
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (value && value.byteLength > 0) {
        const next = Buffer.from(
          value.buffer,
          value.byteOffset,
          value.byteLength,
        )
        pending = pending.length ? Buffer.concat([pending, next]) : next
        // Keep at least 1 byte buffered until EOF so we always know which chunk is final.
        while (pending.length > CHUNK_SIZE) {
          const slice = pending.subarray(0, CHUNK_SIZE)
          pending = pending.subarray(CHUNK_SIZE)
          writeOut(encryptChunk(key, baseIv, index, slice, false))
          index += 1n
        }
      }
    }
    writeOut(encryptChunk(key, baseIv, index, pending, true))
    return { bytes, sha256: hash.digest("hex") }
  } finally {
    reader.releaseLock()
    closeSync(fd)
  }
}

/** Stream-decrypt an encrypted backup file into a ReadableStream without buffering the full archive. */
export function createDecryptStream(
  srcPath: string,
  passphrase: string,
  onError?: (err: Error) => void,
  onFinal?: () => void,
): ReadableStream<Uint8Array> {
  let fd: number | null = null
  let key: Buffer | null = null
  let baseIv: Buffer | null = null
  let index = 0n
  let sawFinal = false
  let eof = false

  function fail(
    controller: ReadableStreamDefaultController<Uint8Array>,
    msg: string,
  ) {
    if (fd !== null) {
      closeSync(fd)
      fd = null
    }
    const err = new Error(msg)
    onError?.(err)
    controller.error(err)
  }

  function readExact(target: Buffer): number {
    if (fd === null) return 0
    let filled = 0
    while (filled < target.length) {
      const n = readSync(fd, target, filled, target.length - filled, null)
      if (n === 0) break
      filled += n
    }
    return filled
  }

  return new ReadableStream<Uint8Array>({
    start() {
      fd = openSync(srcPath, "r")
      const header = Buffer.alloc(HEADER_LEN)
      const got = readExact(header)
      if (got < HEADER_LEN || !isEncryptedBuffer(header)) {
        closeSync(fd)
        fd = null
        const err = new Error("Invalid encrypted backup header")
        onError?.(err)
        throw err
      }
      const salt = header.subarray(MAGIC.length, MAGIC.length + SALT_LEN)
      baseIv = Buffer.from(header.subarray(MAGIC.length + SALT_LEN, HEADER_LEN))
      try {
        key = deriveKey(passphrase, salt)
      } catch (caught) {
        closeSync(fd)
        fd = null
        const err =
          caught instanceof Error
            ? caught
            : new Error("Backup decryption failed")
        onError?.(err)
        throw err
      }
    },
    pull(controller) {
      if (fd === null || !key || !baseIv || eof) {
        controller.close()
        return
      }
      const frameHead = Buffer.alloc(FRAME_HEADER_LEN)
      const headRead = readExact(frameHead)
      if (headRead === 0) {
        closeSync(fd)
        fd = null
        eof = true
        if (!sawFinal) {
          fail(controller, "Truncated encrypted backup (missing final frame)")
          return
        }
        controller.close()
        return
      }
      if (sawFinal) {
        fail(controller, "Trailing data after encrypted backup stream")
        return
      }
      if (headRead < FRAME_HEADER_LEN) {
        fail(controller, "Truncated encrypted backup frame")
        return
      }
      const len = frameHead.readUInt32BE(0)
      const flags = frameHead[4]
      if (flags !== 0 && flags !== FLAG_FINAL) {
        fail(controller, "Invalid encrypted backup frame flags")
        return
      }
      if (len > CHUNK_SIZE * 2) {
        fail(controller, "Encrypted backup frame exceeds maximum size")
        return
      }
      const payload = Buffer.alloc(len + TAG_LEN)
      if (readExact(payload) < len + TAG_LEN) {
        fail(controller, "Truncated encrypted backup payload")
        return
      }
      const body = payload.subarray(0, len)
      const tag = payload.subarray(len)
      const isFinal = flags === FLAG_FINAL
      let plain: Buffer
      try {
        plain = decryptChunk(key, baseIv, index, body, tag, isFinal)
      } catch {
        fail(
          controller,
          "Backup decryption failed (wrong passphrase or tampered archive)",
        )
        return
      }
      index += 1n
      if (isFinal) sawFinal = true
      if (plain.length > 0) controller.enqueue(plain)
      if (isFinal) {
        // Verify no trailing bytes exist after final frame
        const extra = Buffer.alloc(1)
        const extraRead = readExact(extra)
        closeSync(fd)
        fd = null
        eof = true
        if (extraRead > 0) {
          fail(controller, "Trailing data after encrypted backup stream")
          return
        }
        onFinal?.()
        controller.close()
      }
    },
    cancel() {
      if (fd !== null) {
        closeSync(fd)
        fd = null
      }
    },
  })
}

/** Verify every chunk auth tag, final frame, and exact EOF of an encrypted file in constant memory. */
export async function verifyEncryptedFileComplete(
  srcPath: string,
  passphrase: string,
): Promise<void> {
  let err: Error | null = null
  let reachedFinal = false
  const stream = createDecryptStream(
    srcPath,
    passphrase,
    (e) => {
      err = e
    },
    () => {
      reachedFinal = true
    },
  )
  const reader = stream.getReader()
  try {
    while (true) {
      const { done } = await reader.read()
      if (done) break
    }
  } finally {
    reader.releaseLock()
  }
  if (err) throw err
  if (!reachedFinal) {
    throw new Error("Truncated encrypted backup (missing final frame)")
  }
}

export async function sha256File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256")
    const stream = createReadStream(filePath)
    stream.on("data", (chunk) => hash.update(chunk))
    stream.on("error", reject)
    stream.on("end", () => resolve(hash.digest("hex")))
  })
}

export function gunzipBounded(
  data: Uint8Array,
  maxBytes = DEFAULT_MAX_GUNZIP_BYTES,
): Buffer {
  try {
    return gunzipSync(data, { maxOutputLength: maxBytes })
  } catch (error) {
    const msg = error instanceof Error ? error.message : "gunzip failed"
    throw new Error(`Invalid or oversized gzip archive: ${msg}`)
  }
}
