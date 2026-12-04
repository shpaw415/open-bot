import { describe, expect, test } from "bun:test"
import {
  base64urlToBuffer,
  browserSupportsWebAuthn,
  bufferToBase64url,
} from "./webauthn"

describe("base64url conversion", () => {
  test("round-trips arbitrary bytes", () => {
    const bytes = new Uint8Array([0xfb, 0xff, 0x00, 0x10, 0xab, 0x3e])
    const encoded = bufferToBase64url(bytes)
    expect(encoded).not.toContain("+")
    expect(encoded).not.toContain("/")
    expect(encoded).not.toContain("=")
    expect(new Uint8Array(base64urlToBuffer(encoded))).toEqual(bytes)
  })

  test("decodes unpadded input of every length class", () => {
    for (const sample of ["Zg", "Zm8", "Zm9v", "Zm9vYg", "Zm9vYmE"]) {
      expect(bufferToBase64url(base64urlToBuffer(sample))).toBe(sample)
    }
  })

  test("accepts an ArrayBuffer as well as a view", () => {
    const buffer = new Uint8Array([104, 105]).buffer
    expect(bufferToBase64url(buffer)).toBe("aGk")
  })
})

describe("browserSupportsWebAuthn", () => {
  test("is false outside a browser", () => {
    expect(browserSupportsWebAuthn()).toBe(false)
  })
})
