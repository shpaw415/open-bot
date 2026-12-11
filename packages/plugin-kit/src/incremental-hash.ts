// Incremental SHA-1, SHA-256 and SHA-512 for plugin-kit, which runs in a
// review Worker and on a control plane with no streaming digest between
// them: WebCrypto hashes a whole buffer at once. The npm registry's
// integrity is a digest of the whole compressed tarball, so a reader that
// hashes it as it flows never holds that tarball.
//
// The constants are derived here from the primes they come from rather than
// typed, and `incremental-hash.test.ts` checks every digest against
// WebCrypto's over many lengths and chunk splits.

export type HashAlgorithm = "SHA-1" | "SHA-256" | "SHA-512"

export type IncrementalHash = {
  update(bytes: Uint8Array): void
  digest(): Uint8Array
}

const rotl32 = (word: number, by: number) =>
  ((word << by) | (word >>> (32 - by))) >>> 0
const rotr32 = (word: number, by: number) =>
  ((word >>> by) | (word << (32 - by))) >>> 0

function bigEndian32(bytes: Uint8Array, at: number): number {
  return (
    (bytes[at] ?? 0) * 0x1000000 +
    (((bytes[at + 1] ?? 0) << 16) |
      ((bytes[at + 2] ?? 0) << 8) |
      (bytes[at + 3] ?? 0))
  )
}

// floor(fractional part of the root of `prime`, times 2^32): where the
// 32-bit constants of this family come from. Double precision carries the
// 32 bits exactly this far from an integer boundary.
function rootFraction32(prime: number, root: (value: number) => number) {
  return Math.floor((root(prime) % 1) * 0x100000000) >>> 0
}

// The integer root of a BigInt: Newton's iteration from above, stopped when
// it stops falling, then corrected step by step — the iteration with floor
// division is not trusted to land exactly.
function integerRoot(value: bigint, degree: bigint): bigint {
  let root = 1n << 68n
  for (;;) {
    const next = ((degree - 1n) * root + value / root ** (degree - 1n)) / degree
    if (next >= root) break
    root = next
  }
  while ((root + 1n) ** degree <= value) root += 1n
  while (root ** degree > value) root -= 1n
  return root
}

const PRIMES = (() => {
  const primes: number[] = []
  for (let candidate = 2; primes.length < 80; candidate++) {
    if (primes.every((prime) => candidate % prime !== 0)) primes.push(candidate)
  }
  return primes
})()

const SHA1_IV = new Uint32Array([
  0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0,
])
const SHA256_K = new Uint32Array(
  PRIMES.slice(0, 64).map((prime) => rootFraction32(prime, Math.cbrt)),
)
const SHA256_IV = new Uint32Array(
  PRIMES.slice(0, 8).map((prime) => rootFraction32(prime, Math.sqrt)),
)

// SHA-512's constants need 64 bits: floor(fractional part × 2^64) is the low
// 64 bits of floor(root(prime × 2^(64 × degree))), each word held as a high
// and a low 32-bit half. Computed on first use: BigInt roots are not free.
let SHA512: { k: Uint32Array; iv: Uint32Array } | null = null
function sha512Constants() {
  if (SHA512) return SHA512
  const words = (count: number, degree: bigint, shift: bigint) => {
    const out = new Uint32Array(count * 2)
    for (let index = 0; index < count; index++) {
      const root = integerRoot(BigInt(PRIMES[index] ?? 0) << shift, degree)
      out[index * 2] = Number((root >> 32n) & 0xffffffffn)
      out[index * 2 + 1] = Number(root & 0xffffffffn)
    }
    return out
  }
  SHA512 = { k: words(80, 3n, 192n), iv: words(8, 2n, 128n) }
  return SHA512
}

// --- 32-bit rounds -----------------------------------------------------------

// The message schedule of a block, in place; each function keeps its own
// scratch: a hash is never computed re-entrantly.
const SHA1_W = new Uint32Array(16)

function sha1Compress(state: Uint32Array, block: Uint8Array): void {
  let a = state[0] ?? 0
  let b = state[1] ?? 0
  let c = state[2] ?? 0
  let d = state[3] ?? 0
  let e = state[4] ?? 0
  for (let round = 0; round < 80; round++) {
    const slot = round & 15
    let word: number
    if (round < 16) word = SHA1_W[slot] = bigEndian32(block, round * 4)
    else {
      const mixed = rotl32(
        (SHA1_W[(round + 13) & 15] ?? 0) ^
          (SHA1_W[(round + 8) & 15] ?? 0) ^
          (SHA1_W[(round + 2) & 15] ?? 0) ^
          (SHA1_W[slot] ?? 0),
        1,
      )
      word = SHA1_W[slot] = mixed
    }
    const f =
      round < 20
        ? (b & c) | (~b & d)
        : round < 40 || round >= 60
          ? b ^ c ^ d
          : (b & c) | (b & d) | (c & d)
    const k =
      round < 20
        ? 0x5a827999
        : round < 40
          ? 0x6ed9eba1
          : round < 60
            ? 0x8f1bbcdc
            : 0xca62c1d6
    const temp = (rotl32(a, 5) + (f >>> 0) + e + k + word) >>> 0
    e = d
    d = c
    c = rotl32(b, 30)
    b = a
    a = temp
  }
  state[0] = ((state[0] ?? 0) + a) >>> 0
  state[1] = ((state[1] ?? 0) + b) >>> 0
  state[2] = ((state[2] ?? 0) + c) >>> 0
  state[3] = ((state[3] ?? 0) + d) >>> 0
  state[4] = ((state[4] ?? 0) + e) >>> 0
}

const SHA256_W = new Uint32Array(64)

function sha256Compress(state: Uint32Array, block: Uint8Array): void {
  for (let index = 0; index < 16; index++)
    SHA256_W[index] = bigEndian32(block, index * 4)
  for (let index = 16; index < 64; index++) {
    const x = SHA256_W[index - 15] ?? 0
    const y = SHA256_W[index - 2] ?? 0
    const s0 = rotr32(x, 7) ^ rotr32(x, 18) ^ (x >>> 3)
    const s1 = rotr32(y, 17) ^ rotr32(y, 19) ^ (y >>> 10)
    SHA256_W[index] =
      ((SHA256_W[index - 16] ?? 0) + s0 + (SHA256_W[index - 7] ?? 0) + s1) >>> 0
  }
  let a = state[0] ?? 0
  let b = state[1] ?? 0
  let c = state[2] ?? 0
  let d = state[3] ?? 0
  let e = state[4] ?? 0
  let f = state[5] ?? 0
  let g = state[6] ?? 0
  let h = state[7] ?? 0
  for (let round = 0; round < 64; round++) {
    const sum1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25)
    const choose = (e & f) ^ (~e & g)
    const temp1 =
      (h +
        sum1 +
        (choose >>> 0) +
        (SHA256_K[round] ?? 0) +
        (SHA256_W[round] ?? 0)) >>>
      0
    const sum0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22)
    const majority = (a & b) ^ (a & c) ^ (b & c)
    const temp2 = (sum0 + (majority >>> 0)) >>> 0
    h = g
    g = f
    f = e
    e = (d + temp1) >>> 0
    d = c
    c = b
    b = a
    a = (temp1 + temp2) >>> 0
  }
  state[0] = ((state[0] ?? 0) + a) >>> 0
  state[1] = ((state[1] ?? 0) + b) >>> 0
  state[2] = ((state[2] ?? 0) + c) >>> 0
  state[3] = ((state[3] ?? 0) + d) >>> 0
  state[4] = ((state[4] ?? 0) + e) >>> 0
  state[5] = ((state[5] ?? 0) + f) >>> 0
  state[6] = ((state[6] ?? 0) + g) >>> 0
  state[7] = ((state[7] ?? 0) + h) >>> 0
}

// --- SHA-512: 64-bit words, each two 32-bit halves ----------------------------

// One block of SHA-512, with the 64-bit arithmetic written out where it
// runs: at 128-byte blocks this is the hot loop of a tarball's digest, and a
// word is a high and a low half (`h`/`l`) added with its carry by hand. A
// shift by 32 would wrap to a shift by 0 in JavaScript, so every rotation
// and shift here is spelled for its own amount.
const SHA512_W = new Uint32Array(160)

function sha512Compress(state: Uint32Array, block: Uint8Array): void {
  const { k } = sha512Constants()
  const w = SHA512_W
  for (let index = 0; index < 16; index++) {
    w[index * 2] = bigEndian32(block, index * 8)
    w[index * 2 + 1] = bigEndian32(block, index * 8 + 4)
  }
  for (let index = 16; index < 80; index++) {
    // W[index] = W[index-16] + s0(W[index-15]) + W[index-7] + s1(W[index-2]),
    // s0 = rotate 1 ^ rotate 8 ^ shift 7 and s1 = rotate 19 ^ rotate 61 ^
    // shift 6 (a rotate by 61 is a rotate by 29 across the halves).
    const xh = w[(index - 15) * 2] ?? 0
    const xl = w[(index - 15) * 2 + 1] ?? 0
    const yh = w[(index - 2) * 2] ?? 0
    const yl = w[(index - 2) * 2 + 1] ?? 0
    const s0h =
      ((xh >>> 1) ^ (xl << 31) ^ (xh >>> 8) ^ (xl << 24) ^ (xh >>> 7)) >>> 0
    const s0l =
      ((xl >>> 1) ^
        (xh << 31) ^
        (xl >>> 8) ^
        (xh << 24) ^
        (xl >>> 7) ^
        (xh << 25)) >>>
      0
    const s1h =
      ((yh >>> 19) ^ (yl << 13) ^ (yl >>> 29) ^ (yh << 3) ^ (yh >>> 6)) >>> 0
    const s1l =
      ((yl >>> 19) ^
        (yh << 13) ^
        (yh >>> 29) ^
        (yl << 3) ^
        (yl >>> 6) ^
        (yh << 26)) >>>
      0
    const a = (index - 16) * 2
    const b = (index - 7) * 2
    let low = (w[a + 1] ?? 0) + s0l
    let high = (w[a] ?? 0) + s0h + (low > 0xffffffff ? 1 : 0)
    low = (low >>> 0) + (w[b + 1] ?? 0)
    high += (w[b] ?? 0) + (low > 0xffffffff ? 1 : 0)
    low = (low >>> 0) + s1l
    high += s1h + (low > 0xffffffff ? 1 : 0)
    w[index * 2] = high
    w[index * 2 + 1] = low
  }
  let ah = state[0] ?? 0
  let al = state[1] ?? 0
  let bh = state[2] ?? 0
  let bl = state[3] ?? 0
  let ch = state[4] ?? 0
  let cl = state[5] ?? 0
  let dh = state[6] ?? 0
  let dl = state[7] ?? 0
  let eh = state[8] ?? 0
  let el = state[9] ?? 0
  let fh = state[10] ?? 0
  let fl = state[11] ?? 0
  let gh = state[12] ?? 0
  let gl = state[13] ?? 0
  let hh = state[14] ?? 0
  let hl = state[15] ?? 0
  // The carry of one 64-bit addition.
  let low = 0
  for (let round = 0; round < 80; round++) {
    // T1 = Σ1(e) + Ch(e, f, g) + h + K + W; Σ1 = rotate 14 ^ rotate 18 ^
    // rotate 41 (a rotate by 41 is a rotate by 9 across the halves).
    const big1h =
      ((eh >>> 14) ^
        (el << 18) ^
        (eh >>> 18) ^
        (el << 14) ^
        (el >>> 9) ^
        (eh << 23)) >>>
      0
    const big1l =
      ((el >>> 14) ^
        (eh << 18) ^
        (el >>> 18) ^
        (eh << 14) ^
        (eh >>> 9) ^
        (el << 23)) >>>
      0
    const chooseH = ((eh & fh) ^ (~eh & gh)) >>> 0
    const chooseL = ((el & fl) ^ (~el & gl)) >>> 0
    let t1l = hl + big1l
    let t1h = hh + big1h + (t1l > 0xffffffff ? 1 : 0)
    t1l = (t1l >>> 0) + chooseL
    t1h += chooseH + (t1l > 0xffffffff ? 1 : 0)
    t1l = (t1l >>> 0) + (w[round * 2 + 1] ?? 0)
    t1h += (w[round * 2] ?? 0) + (t1l > 0xffffffff ? 1 : 0)
    t1l = (t1l >>> 0) + (k[round * 2 + 1] ?? 0)
    t1h = (t1h + (k[round * 2] ?? 0) + (t1l > 0xffffffff ? 1 : 0)) >>> 0
    t1l >>>= 0
    // T2 = Σ0(a) + Maj(a, b, c); Σ0 = rotate 28 ^ rotate 34 ^ rotate 39
    // (34 and 39 cross the halves, as rotates by 2 and by 7).
    const big0h =
      ((ah >>> 28) ^
        (al << 4) ^
        (al >>> 2) ^
        (ah << 30) ^
        (al >>> 7) ^
        (ah << 25)) >>>
      0
    const big0l =
      ((al >>> 28) ^
        (ah << 4) ^
        (ah >>> 2) ^
        (al << 30) ^
        (ah >>> 7) ^
        (al << 25)) >>>
      0
    const majorH = ((ah & bh) ^ (ah & ch) ^ (bh & ch)) >>> 0
    const majorL = ((al & bl) ^ (al & cl) ^ (bl & cl)) >>> 0
    let t2l = big0l + majorL
    const t2h = (big0h + majorH + (t2l > 0xffffffff ? 1 : 0)) >>> 0
    t2l >>>= 0
    hh = gh
    hl = gl
    gh = fh
    gl = fl
    fh = eh
    fl = el
    low = dl + t1l
    eh = (dh + t1h + (low > 0xffffffff ? 1 : 0)) >>> 0
    el = low >>> 0
    dh = ch
    dl = cl
    ch = bh
    cl = bl
    bh = ah
    bl = al
    low = t1l + t2l
    ah = (t1h + t2h + (low > 0xffffffff ? 1 : 0)) >>> 0
    al = low >>> 0
  }
  // state = state + a..h
  const add = (index: number, word: number, half: number) => {
    const sum = (state[index + 1] ?? 0) + half
    state[index] = (state[index] ?? 0) + word + (sum > 0xffffffff ? 1 : 0)
    state[index + 1] = sum
  }
  add(0, ah, al)
  add(2, bh, bl)
  add(4, ch, cl)
  add(6, dh, dl)
  add(8, eh, el)
  add(10, fh, fl)
  add(12, gh, gl)
  add(14, hh, hl)
}

// --- the shared skeleton -------------------------------------------------------

type Compress = (state: Uint32Array, block: Uint8Array) => void

// One block at a time is folded into the state; the count of hashed bytes
// pads the last block with the length the family specifies.
function merkleDamgard(
  blockBytes: number,
  lengthBytes: 8 | 16,
  initial: Uint32Array,
  compress: Compress,
): IncrementalHash {
  const state = new Uint32Array(initial)
  const block = new Uint8Array(blockBytes)
  let held = 0
  let total = 0
  return {
    update(bytes) {
      total += bytes.byteLength
      let offset = 0
      if (held > 0) {
        const taken = Math.min(blockBytes - held, bytes.byteLength)
        block.set(bytes.subarray(0, taken), held)
        held += taken
        offset = taken
        if (held === blockBytes) {
          compress(state, block)
          held = 0
        }
      }
      while (offset + blockBytes <= bytes.byteLength) {
        compress(state, bytes.subarray(offset, offset + blockBytes))
        offset += blockBytes
      }
      if (offset < bytes.byteLength) {
        block.set(bytes.subarray(offset))
        held = bytes.byteLength - offset
      }
    },
    digest() {
      // 0x80, zeros, then the bit count in the last bytes of one or two
      // blocks; a 128-bit count has 64 zero bits first.
      const tail = new Uint8Array(blockBytes * 2)
      tail.set(block.subarray(0, held))
      tail[held] = 0x80
      const lengthAt =
        held + 1 + lengthBytes <= blockBytes ? blockBytes : blockBytes * 2
      const high = Math.floor(total / 0x20000000)
      const low = (total % 0x20000000) * 8
      tail.set(
        [
          high >>> 24,
          (high >>> 16) & 0xff,
          (high >>> 8) & 0xff,
          high & 0xff,
          low >>> 24,
          (low >>> 16) & 0xff,
          (low >>> 8) & 0xff,
          low & 0xff,
        ],
        lengthAt - 8,
      )
      compress(state, tail.subarray(0, blockBytes))
      if (lengthAt === blockBytes * 2)
        compress(state, tail.subarray(blockBytes))
      const out = new Uint8Array(state.length * 4)
      for (let position = 0; position < state.length; position++) {
        out[position * 4] = (state[position] ?? 0) >>> 24
        out[position * 4 + 1] = ((state[position] ?? 0) >>> 16) & 0xff
        out[position * 4 + 2] = ((state[position] ?? 0) >>> 8) & 0xff
        out[position * 4 + 3] = (state[position] ?? 0) & 0xff
      }
      return out
    },
  }
}

export function incrementalDigest(algorithm: HashAlgorithm): IncrementalHash {
  if (algorithm === "SHA-1") return merkleDamgard(64, 8, SHA1_IV, sha1Compress)
  if (algorithm === "SHA-256")
    return merkleDamgard(64, 8, SHA256_IV, sha256Compress)
  return merkleDamgard(128, 16, sha512Constants().iv, sha512Compress)
}
