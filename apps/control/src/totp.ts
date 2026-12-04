import { createHmac, randomBytes, timingSafeEqual } from "node:crypto"

// RFC 4226 HOTP / RFC 6238 TOTP (SHA-1, 30 s step, 6 digits — the shape
// every authenticator app defaults to), plus the base32 secret encoding
// and one-time recovery codes. Zero dependencies, like passwords.ts.

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"
export const TOTP_STEP_SECONDS = 30
export const TOTP_DIGITS = 6
// Accept the neighbouring steps too — phone and server clocks drift.
export const TOTP_WINDOW = 1
export const RECOVERY_CODE_COUNT = 10

export function base32Encode(bytes: Uint8Array): string {
  let bits = 0
  let value = 0
  let out = ""
  for (const byte of bytes) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31]
  return out
}

export function base32Decode(input: string): Uint8Array | null {
  const clean = input.toUpperCase().replace(/[\s=]/g, "")
  let bits = 0
  let value = 0
  const out: number[] = []
  for (const char of clean) {
    const index = BASE32_ALPHABET.indexOf(char)
    if (index < 0) return null
    value = (value << 5) | index
    bits += 5
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff)
      bits -= 8
    }
  }
  return new Uint8Array(out)
}

export function generateTotpSecret(): string {
  // 160 bits, the RFC 4226 recommended minimum for SHA-1 HMAC keys.
  return base32Encode(randomBytes(20))
}

export function hotp(secretBytes: Uint8Array, counter: number): string {
  const message = Buffer.alloc(8)
  message.writeBigUInt64BE(BigInt(counter))
  const digest = createHmac("sha1", Buffer.from(secretBytes))
    .update(message)
    .digest()
  const offset = digest[digest.length - 1] & 0x0f
  const binary =
    ((digest[offset] & 0x7f) << 24) |
    ((digest[offset + 1] & 0xff) << 16) |
    ((digest[offset + 2] & 0xff) << 8) |
    (digest[offset + 3] & 0xff)
  return String(binary % 10 ** TOTP_DIGITS).padStart(TOTP_DIGITS, "0")
}

export function totpStep(atMs: number): number {
  return Math.floor(atMs / 1000 / TOTP_STEP_SECONDS)
}

export function totpCode(secret: string, atMs = Date.now()): string | null {
  const bytes = base32Decode(secret)
  if (!bytes) return null
  return hotp(bytes, totpStep(atMs))
}

/**
 * Verifies a user-entered code against the secret within ±TOTP_WINDOW steps.
 * Returns the matched step so the caller can persist it and refuse replays
 * (any step <= the last accepted one), or null when no step matches.
 */
export function verifyTotp(
  secret: string,
  code: string,
  atMs = Date.now(),
): number | null {
  const clean = code.replace(/\s/g, "")
  if (!/^\d{6}$/.test(clean)) return null
  const bytes = base32Decode(secret)
  if (!bytes) return null
  const current = totpStep(atMs)
  const given = Buffer.from(clean)
  for (let delta = -TOTP_WINDOW; delta <= TOTP_WINDOW; delta++) {
    const step = current + delta
    if (step < 0) continue
    const expected = Buffer.from(hotp(bytes, step))
    if (expected.length === given.length && timingSafeEqual(expected, given)) {
      return step
    }
  }
  return null
}

export function otpauthUri(secret: string, account: string): string {
  const issuer = "open-bot"
  const label = encodeURIComponent(`${issuer}:${account}`)
  const params = new URLSearchParams({
    secret,
    issuer,
    algorithm: "SHA1",
    digits: String(TOTP_DIGITS),
    period: String(TOTP_STEP_SECONDS),
  })
  return `otpauth://totp/${label}?${params.toString()}`
}

// --- recovery codes ---

// Unambiguous alphabet (no 0/O/1/I/L) so codes survive being read aloud
// or typed from paper. 10 chars ≈ 49 bits per code.
const RECOVERY_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"

export function generateRecoveryCodes(count = RECOVERY_CODE_COUNT): string[] {
  const codes: string[] = []
  for (let i = 0; i < count; i++) {
    let raw = ""
    while (raw.length < 10) {
      // Rejection-sample so every alphabet symbol is equally likely.
      for (const byte of randomBytes(16)) {
        if (byte >= 248 || raw.length >= 10) continue
        raw += RECOVERY_ALPHABET[byte % RECOVERY_ALPHABET.length]
      }
    }
    codes.push(`${raw.slice(0, 5)}-${raw.slice(5)}`)
  }
  return codes
}

/** Canonical form for hashing/lookup: uppercase, separators removed. */
export function normalizeRecoveryCode(code: string): string {
  return code.toUpperCase().replace(/[\s-]/g, "")
}

export function looksLikeRecoveryCode(code: string): boolean {
  return /^[A-Z2-9]{10}$/.test(normalizeRecoveryCode(code))
}
