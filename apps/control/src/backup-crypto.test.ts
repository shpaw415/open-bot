import { describe, expect, test } from "bun:test"
import { randomBytes } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  createDecryptStream,
  decryptBuffer,
  encryptBuffer,
  gunzipBounded,
  isEncryptedBuffer,
  isEncryptedFile,
  sha256File,
  streamToFileWithHash,
  verifyEncryptedFileComplete,
} from "./backup-crypto"

describe("backup-crypto", () => {
  test("encryptBuffer / decryptBuffer roundtrip across empty, small, and multi-chunk payloads", () => {
    const pass = "correct-horse-battery-staple"
    for (const size of [0, 17, 65536, 200_000]) {
      const plain = randomBytes(size)
      const enc = encryptBuffer(plain, pass)
      expect(isEncryptedBuffer(enc)).toBe(true)
      expect(decryptBuffer(enc, pass)).toEqual(plain)
    }
  })

  test("rejects wrong passphrase, tampered ciphertext, truncated stream, and trailing bytes", () => {
    const pass = "super-secret-passphrase"
    const plain = randomBytes(150_000)
    const enc = encryptBuffer(plain, pass)

    expect(() => decryptBuffer(enc, "wrong-passphrase")).toThrow(
      /decryption failed/i,
    )

    const flipped = Buffer.from(enc)
    flipped[50] ^= 0xff
    expect(() => decryptBuffer(flipped, pass)).toThrow(/decryption failed/i)

    const truncated = enc.subarray(0, enc.length - 10)
    expect(() => decryptBuffer(truncated, pass)).toThrow(/truncated/i)

    const trailing = Buffer.concat([enc, Buffer.from([0x01])])
    expect(() => decryptBuffer(trailing, pass)).toThrow(/trailing/i)
  })

  test("rejects reordered chunks via index-bound AAD", () => {
    const pass = "order-matters-passphrase"
    const plain = randomBytes(64 * 1024 * 2 + 100)
    const enc = Buffer.from(encryptBuffer(plain, pass))
    // Header = 8 + 16 + 12 = 36 bytes; each full chunk = 5 + 65536 + 16 = 65557 bytes.
    const chunkLen = 5 + 65536 + 16
    const c0 = Buffer.from(enc.subarray(36, 36 + chunkLen))
    const c1 = Buffer.from(enc.subarray(36 + chunkLen, 36 + chunkLen * 2))
    c1.copy(enc, 36)
    c0.copy(enc, 36 + chunkLen)
    expect(() => decryptBuffer(enc, pass)).toThrow(/decryption failed/i)
  })

  test("streamToFileWithHash + createDecryptStream roundtrip in streaming mode with exact SHA-256", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ob-crypto-"))
    try {
      const pass = "streaming-passphrase-123"
      const plain = randomBytes(180_000)
      const dest = join(dir, "archive.tar.gz")
      const readable = new ReadableStream<Uint8Array>({
        start(controller) {
          for (let i = 0; i < plain.length; i += 10_000) {
            controller.enqueue(plain.subarray(i, i + 10_000))
          }
          controller.close()
        },
      })
      const written = await streamToFileWithHash(readable, dest, pass)
      expect(written.bytes).toBe(readFileSync(dest).byteLength)
      expect(written.sha256).toBe(await sha256File(dest))
      expect(isEncryptedFile(dest)).toBe(true)

      const decrypted = Buffer.from(
        await new Response(createDecryptStream(dest, pass)).arrayBuffer(),
      )
      expect(decrypted).toEqual(plain)

      // Streaming decrypt also rejects wrong passphrase.
      await expect(
        new Response(
          createDecryptStream(dest, "nope-wrong-pass"),
        ).arrayBuffer(),
      ).rejects.toThrow(/decryption failed/i)

      // Streaming decrypt rejects trailing bytes appended after final frame.
      writeFileSync(dest, Buffer.concat([readFileSync(dest), Buffer.from("x")]))
      await expect(
        new Response(createDecryptStream(dest, pass)).arrayBuffer(),
      ).rejects.toThrow(/trailing/i)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("verifyEncryptedFileComplete catches truncated and trailing-byte files after early consumer exit", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ob-crypto-verify-"))
    try {
      const pass = "complete-check-passphrase"
      const plain = randomBytes(140_000)
      const dest = join(dir, "enc.bin")
      writeFileSync(dest, encryptBuffer(plain, pass))

      // Valid file passes
      await expect(
        verifyEncryptedFileComplete(dest, pass),
      ).resolves.toBeUndefined()
      // Wrong passphrase rejected
      await expect(
        verifyEncryptedFileComplete(dest, "wrong-pass"),
      ).rejects.toThrow(/decryption failed/i)

      // Trailing garbage appended after valid final frame is caught even if an earlier consumer stopped reading
      const withTail = join(dir, "tail.bin")
      writeFileSync(
        withTail,
        Buffer.concat([readFileSync(dest), Buffer.from("evil")]),
      )
      await expect(verifyEncryptedFileComplete(withTail, pass)).rejects.toThrow(
        /trailing/i,
      )

      // Truncated file missing final frame is caught
      const trunc = join(dir, "trunc.bin")
      writeFileSync(trunc, readFileSync(dest).subarray(0, 80_000))
      await expect(verifyEncryptedFileComplete(trunc, pass)).rejects.toThrow(
        /truncated/i,
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("gunzipBounded blocks oversized decompression bombs", () => {
    const zeros = Buffer.alloc(1024 * 1024, 0)
    const gz = Bun.gzipSync(zeros)
    expect(gunzipBounded(gz, 2 * 1024 * 1024).byteLength).toBe(zeros.byteLength)
    expect(() => gunzipBounded(gz, 16 * 1024)).toThrow(/oversized|limit/i)
  })
})
