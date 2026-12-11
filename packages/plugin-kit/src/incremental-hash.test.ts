import { expect, test } from "bun:test"
import { type HashAlgorithm, incrementalDigest } from "./incremental-hash"

const hex = (bytes: Uint8Array) =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")

async function webCrypto(algorithm: HashAlgorithm, bytes: Uint8Array) {
  return new Uint8Array(
    await crypto.subtle.digest(algorithm, bytes as BufferSource),
  )
}

// The same bytes in the same hash, cut wherever.
function chunked(algorithm: HashAlgorithm, bytes: Uint8Array, cuts: number[]) {
  const hash = incrementalDigest(algorithm)
  let start = 0
  for (const cut of [...cuts, bytes.byteLength]) {
    hash.update(bytes.subarray(start, cut))
    start = cut
  }
  return hash.digest()
}

function pseudoRandom(length: number, seed: number): Uint8Array {
  const out = new Uint8Array(length)
  let state = seed >>> 0
  for (let index = 0; index < length; index++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    out[index] = state >>> 24
  }
  return out
}

const ALGORITHMS: HashAlgorithm[] = ["SHA-1", "SHA-256", "SHA-512"]

test("every digest is WebCrypto's, at every length around the block edges", async () => {
  for (const algorithm of ALGORITHMS) {
    for (let length = 0; length <= 290; length++) {
      const bytes = pseudoRandom(length, length + 1)
      const hash = incrementalDigest(algorithm)
      hash.update(bytes)
      expect(hex(hash.digest()), `${algorithm} ${length}`).toBe(
        hex(await webCrypto(algorithm, bytes)),
      )
    }
  }
})

test("a digest does not depend on where the bytes were cut", async () => {
  for (const algorithm of ALGORITHMS) {
    const bytes = pseudoRandom(100_003, 7)
    const expected = hex(await webCrypto(algorithm, bytes))
    for (const size of [1, 3, 63, 64, 65, 127, 128, 129, 4096, 70_000]) {
      const cuts: number[] = []
      for (let at = size; at < bytes.byteLength; at += size) cuts.push(at)
      expect(hex(chunked(algorithm, bytes, cuts)), `${algorithm} ${size}`).toBe(
        expected,
      )
    }
  }
})

test("empty updates change nothing", async () => {
  for (const algorithm of ALGORITHMS) {
    const bytes = pseudoRandom(300, 3)
    const hash = incrementalDigest(algorithm)
    hash.update(new Uint8Array())
    hash.update(bytes.subarray(0, 100))
    hash.update(new Uint8Array())
    hash.update(bytes.subarray(100))
    hash.update(new Uint8Array())
    expect(hex(hash.digest()), algorithm).toBe(
      hex(await webCrypto(algorithm, bytes)),
    )
  }
})
