// Pixel size read from an image file's first bytes. A chat image is shown
// in a box reserved before the bytes arrive (only images near the viewport
// are loaded), so the layout needs the size up front; decoding the image
// to learn it is what this spares.

export type ImageSize = { width: number; height: number }

const MAX_SIDE = 100_000
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

function ascii(bytes: Uint8Array, at: number, text: string): boolean {
  if (at + text.length > bytes.length) return false
  for (let index = 0; index < text.length; index += 1)
    if (bytes[at + index] !== text.charCodeAt(index)) return false
  return true
}

function size(width: number, height: number): ImageSize | null {
  if (!Number.isInteger(width) || !Number.isInteger(height)) return null
  if (width <= 0 || height <= 0) return null
  if (width > MAX_SIDE || height > MAX_SIDE) return null
  return { width, height }
}

function png(bytes: Uint8Array): ImageSize | null {
  if (!PNG.every((byte, index) => bytes[index] === byte)) return null
  if (!ascii(bytes, 12, "IHDR")) return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  return size(view.getUint32(16), view.getUint32(20))
}

function gif(bytes: Uint8Array): ImageSize | null {
  if (!ascii(bytes, 0, "GIF87a") && !ascii(bytes, 0, "GIF89a")) return null
  return size(
    (bytes[6] ?? 0) | ((bytes[7] ?? 0) << 8),
    (bytes[8] ?? 0) | ((bytes[9] ?? 0) << 8),
  )
}

function jpeg(bytes: Uint8Array): ImageSize | null {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return null
  let at = 2
  while (at + 9 < bytes.length) {
    if (bytes[at] !== 0xff) return null
    const marker = bytes[at + 1] ?? 0
    if (marker === 0xff) {
      at += 1
      continue
    }
    if (
      marker === 0xd8 ||
      (marker >= 0xd0 && marker <= 0xd7) ||
      marker === 0x01
    ) {
      at += 2
      continue
    }
    const length = ((bytes[at + 2] ?? 0) << 8) | (bytes[at + 3] ?? 0)
    if (length < 2) return null
    // A start-of-frame marker (baseline or progressive) carries the
    // dimensions at the same offset; C4/C8/CC are tables, not frames.
    if (
      marker >= 0xc0 &&
      marker <= 0xcf &&
      marker !== 0xc4 &&
      marker !== 0xc8 &&
      marker !== 0xcc
    )
      return size(
        ((bytes[at + 7] ?? 0) << 8) | (bytes[at + 8] ?? 0),
        ((bytes[at + 5] ?? 0) << 8) | (bytes[at + 6] ?? 0),
      )
    at += 2 + length
  }
  return null
}

function webp(bytes: Uint8Array): ImageSize | null {
  if (!ascii(bytes, 0, "RIFF") || !ascii(bytes, 8, "WEBP")) return null
  if (ascii(bytes, 12, "VP8X"))
    return size(
      1 +
        ((bytes[24] ?? 0) | ((bytes[25] ?? 0) << 8) | ((bytes[26] ?? 0) << 16)),
      1 +
        ((bytes[27] ?? 0) | ((bytes[28] ?? 0) << 8) | ((bytes[29] ?? 0) << 16)),
    )
  if (ascii(bytes, 12, "VP8L")) {
    if (bytes[20] !== 0x2f) return null
    const b0 = bytes[21] ?? 0
    const b1 = bytes[22] ?? 0
    const b2 = bytes[23] ?? 0
    const b3 = bytes[24] ?? 0
    return size(
      1 + (b0 | ((b1 & 0x3f) << 8)),
      1 + ((b1 >> 6) | (b2 << 2) | ((b3 & 0x0f) << 10)),
    )
  }
  if (ascii(bytes, 12, "VP8 ")) {
    if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a)
      return null
    return size(
      ((bytes[26] ?? 0) | ((bytes[27] ?? 0) << 8)) & 0x3fff,
      ((bytes[28] ?? 0) | ((bytes[29] ?? 0) << 8)) & 0x3fff,
    )
  }
  return null
}

function bmp(bytes: Uint8Array): ImageSize | null {
  if (!ascii(bytes, 0, "BM") || bytes.length < 26) return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  return size(
    Math.abs(view.getInt32(18, true)),
    Math.abs(view.getInt32(22, true)),
  )
}

const READERS = [png, gif, jpeg, webp, bmp]

/** Pixel size, or null for a truncated, unsupported or non-image payload. */
export function imageSize(bytes: Uint8Array): ImageSize | null {
  if (bytes.length < 24) return null
  for (const read of READERS) {
    const found = read(bytes)
    if (found) return found
  }
  return null
}
