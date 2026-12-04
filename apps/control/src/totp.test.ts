import { describe, expect, test } from "bun:test"
import {
  base32Decode,
  base32Encode,
  generateRecoveryCodes,
  generateTotpSecret,
  hotp,
  looksLikeRecoveryCode,
  normalizeRecoveryCode,
  otpauthUri,
  totpCode,
  verifyTotp,
} from "./totp"

// RFC 6238 Appendix B test secret for SHA-1: ASCII "12345678901234567890".
const RFC_SECRET_BYTES = new TextEncoder().encode("12345678901234567890")
const RFC_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"

describe("base32", () => {
  test("encodes the RFC secret and round-trips", () => {
    expect(base32Encode(RFC_SECRET_BYTES)).toBe(RFC_SECRET)
    expect(base32Decode(RFC_SECRET)).toEqual(RFC_SECRET_BYTES)
    // lowercase and padding are tolerated on decode
    expect(base32Decode(`${RFC_SECRET.toLowerCase()}====`)).toEqual(
      RFC_SECRET_BYTES,
    )
  })

  test("rejects characters outside the alphabet", () => {
    expect(base32Decode("GEZD!NBV")).toBeNull()
    expect(base32Decode("0189")).toBeNull()
  })

  test("generated secrets decode to 20 bytes", () => {
    const secret = generateTotpSecret()
    expect(base32Decode(secret)?.length).toBe(20)
  })
})

describe("totp", () => {
  // RFC 6238 vectors truncated to 6 digits.
  const vectors: [number, string][] = [
    [59, "287082"],
    [1111111109, "081804"],
    [1111111111, "050471"],
    [1234567890, "005924"],
    [2000000000, "279037"],
  ]
  for (const [atSeconds, expected] of vectors) {
    test(`RFC 6238 vector at ${atSeconds}s`, () => {
      expect(totpCode(RFC_SECRET, atSeconds * 1000)).toBe(expected)
      expect(verifyTotp(RFC_SECRET, expected, atSeconds * 1000)).toBe(
        Math.floor(atSeconds / 30),
      )
    })
  }

  test("hotp counter 0 matches RFC 4226", () => {
    expect(hotp(RFC_SECRET_BYTES, 0)).toBe("755224")
    expect(hotp(RFC_SECRET_BYTES, 9)).toBe("520489")
  })

  test("accepts ±1 step of clock drift, refuses ±2", () => {
    const secret = generateTotpSecret()
    const at = 1_700_000_000_000
    const code = totpCode(secret, at)
    if (!code) throw new Error("no code")
    expect(verifyTotp(secret, code, at + 30_000)).not.toBeNull()
    expect(verifyTotp(secret, code, at - 30_000)).not.toBeNull()
    expect(verifyTotp(secret, code, at + 60_000)).toBeNull()
    expect(verifyTotp(secret, code, at - 60_000)).toBeNull()
  })

  test("refuses malformed codes", () => {
    const secret = generateTotpSecret()
    expect(verifyTotp(secret, "12345")).toBeNull()
    expect(verifyTotp(secret, "abcdef")).toBeNull()
    expect(verifyTotp(secret, "")).toBeNull()
    expect(verifyTotp(secret, "0000000")).toBeNull()
  })

  test("spaces in the entered code are tolerated", () => {
    const at = 1_700_000_000_000
    const code = totpCode(RFC_SECRET, at)
    if (!code) throw new Error("no code")
    expect(
      verifyTotp(RFC_SECRET, `${code.slice(0, 3)} ${code.slice(3)}`, at),
    ).not.toBeNull()
  })

  test("otpauth uri carries issuer, account and parameters", () => {
    const uri = otpauthUri(RFC_SECRET, "a@example.com")
    expect(uri.startsWith("otpauth://totp/open-bot%3Aa%40example.com?")).toBe(
      true,
    )
    expect(uri).toContain(`secret=${RFC_SECRET}`)
    expect(uri).toContain("issuer=open-bot")
    expect(uri).toContain("digits=6")
    expect(uri).toContain("period=30")
  })
})

describe("recovery codes", () => {
  test("generates 10 unambiguous formatted codes", () => {
    const codes = generateRecoveryCodes()
    expect(codes.length).toBe(10)
    expect(new Set(codes).size).toBe(10)
    for (const code of codes) {
      expect(code).toMatch(/^[A-Z2-9]{5}-[A-Z2-9]{5}$/)
      expect(code).not.toMatch(/[01IOL]/)
      expect(looksLikeRecoveryCode(code)).toBe(true)
      expect(looksLikeRecoveryCode(code.toLowerCase())).toBe(true)
    }
  })

  test("normalization strips dashes/spaces and uppercases", () => {
    expect(normalizeRecoveryCode("ab3de-f6h7k")).toBe("AB3DEF6H7K")
    expect(normalizeRecoveryCode(" AB3DE F6H7K ")).toBe("AB3DEF6H7K")
  })

  test("a 6-digit totp code is not a recovery code", () => {
    expect(looksLikeRecoveryCode("123456")).toBe(false)
    expect(looksLikeRecoveryCode("hello")).toBe(false)
  })
})
