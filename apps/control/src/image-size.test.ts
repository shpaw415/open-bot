import { describe, expect, test } from "bun:test"
import { imageSize } from "./image-size"

const be16 = (value: number) => [(value >> 8) & 0xff, value & 0xff]

function png(width: number, height: number): Uint8Array {
  return new Uint8Array([
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
    0,
    0,
    0,
    13,
    73,
    72,
    68,
    82,
    ...be16(width >> 16),
    ...be16(width & 0xffff),
    ...be16(height >> 16),
    ...be16(height & 0xffff),
    8,
    2,
    0,
    0,
    0,
  ])
}

function jpegSegments(width: number, height: number): number[] {
  return [
    // APP0 with a 16-byte payload: skipped by its length.
    0xff,
    0xe0,
    0,
    16,
    ...Array.from({ length: 14 }, () => 0x4a),
    // A DHT segment sits in the SOF range but is a table.
    0xff,
    0xc4,
    0,
    5,
    1,
    2,
    3,
    // SOF2 (progressive): height then width.
    0xff,
    0xc2,
    0,
    17,
    8,
    ...be16(height),
    ...be16(width),
    ...Array.from({ length: 9 }, () => 1),
  ]
}

function riff(chunk: string): Uint8Array {
  const bytes = new Uint8Array(30)
  bytes.set([82, 73, 70, 70], 0)
  bytes.set([87, 69, 66, 80], 8)
  bytes.set(
    [...chunk].map((char) => char.charCodeAt(0)),
    12,
  )
  return bytes
}

describe("imageSize", () => {
  test("reads PNG, GIF, JPEG, WebP and BMP headers", () => {
    expect(imageSize(png(1920, 1200))).toEqual({ width: 1920, height: 1200 })
    expect(
      imageSize(
        new Uint8Array([
          71, 73, 70, 56, 57, 97, 0x10, 0x01, 0x40, 0x01, 0, 0, 0, 0, 0, 0, 0,
          0, 0, 0, 0, 0, 0, 0,
        ]),
      ),
    ).toEqual({ width: 272, height: 320 })
    expect(
      imageSize(new Uint8Array([0xff, 0xd8, ...jpegSegments(1024, 768)])),
    ).toEqual({ width: 1024, height: 768 })
    const extended = riff("VP8X")
    extended.set([0xff, 0x03, 0x00, 0xff, 0x01, 0x00], 24)
    expect(imageSize(extended)).toEqual({ width: 1024, height: 512 })
    const lossless = riff("VP8L")
    lossless.set([0x2f, 0xff, 0x00, 0x00, 0x00], 20)
    expect(imageSize(lossless)).toEqual({ width: 256, height: 1 })
    const lossy = riff("VP8 ")
    lossy.set([0x9d, 0x01, 0x2a, 0x00, 0x04, 0x00, 0x03], 23)
    expect(imageSize(lossy)).toEqual({ width: 1024, height: 768 })
    const bitmap = new Uint8Array(26)
    bitmap.set([66, 77], 0)
    bitmap.set([40, 0, 0, 0], 14)
    bitmap.set([0xf0, 0, 0, 0], 18)
    bitmap.set([0x38, 0xff, 0xff, 0xff], 22)
    expect(imageSize(bitmap)).toEqual({ width: 240, height: 200 })
  })

  test("answers null for anything it cannot vouch for", () => {
    expect(imageSize(new Uint8Array(10))).toBeNull()
    expect(imageSize(new Uint8Array(64))).toBeNull()
    expect(imageSize(png(0, 10))).toBeNull()
    expect(imageSize(png(200_000, 10))).toBeNull()
    expect(
      imageSize(
        new Uint8Array([
          0xff, 0xd8, 0, 16, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12,
        ]),
      ),
    ).toBeNull()
    const broken = riff("VP8 ")
    broken.set([0, 0, 0, 0, 0, 0, 0], 23)
    expect(imageSize(broken)).toBeNull()
    const unknown = riff("ANIM")
    unknown.set([1, 1, 1, 1, 1, 1], 24)
    expect(imageSize(unknown)).toBeNull()
  })
})
