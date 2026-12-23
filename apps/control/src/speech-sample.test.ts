import { expect, test } from "bun:test"
import { speechWav } from "./speech-chunks"
import { speechSampleMime } from "./speech-sample"

test("a speech sample must have audio beyond its container headers", () => {
  for (const text of [
    "ID3",
    "ID3-private-audio",
    "OggS",
    "RIFF0000WAVE",
    "<html>",
  ]) {
    expect(speechSampleMime(Buffer.from(text))).toBeNull()
  }
  expect(speechSampleMime(Buffer.from([0xff, 0xfb]))).toBeNull()
  expect(speechSampleMime(speechWav([]))).toBeNull()
  const wav = speechWav([Buffer.alloc(1600)])
  expect(speechSampleMime(wav.subarray(0, -1))).toBeNull()
  expect(speechSampleMime(wav)).toBe("audio/wav")
})

test("MP3 requires a full frame, with or without ID3 metadata", () => {
  const frame = Buffer.alloc(417)
  frame.set([0xff, 0xfb, 0x90, 0x00]) // MPEG-1 Layer III, 128 kbps, 44.1 kHz
  const tag = Buffer.from([73, 68, 51, 4, 0, 0, 0, 0, 0, 2, 0, 0])
  for (const data of [frame, Buffer.concat([tag, frame])]) {
    expect(speechSampleMime(data.subarray(0, -1))).toBeNull()
    expect(speechSampleMime(data)).toBe("audio/mpeg")
  }
})

test("Ogg headers alone do not count as playback", () => {
  function page(packet: Buffer, time: number) {
    const header = Buffer.alloc(28)
    header.write("OggS")
    header.writeUInt32LE(time, 6)
    header[26] = 1
    header[27] = packet.length
    return Buffer.concat([header, packet])
  }
  const head = page(Buffer.from("OpusHead"), 0)
  const clip = Buffer.concat([head, page(Buffer.from([0xf8, 0xff, 0xfe]), 960)])
  expect(speechSampleMime(head)).toBeNull()
  expect(speechSampleMime(clip.subarray(0, -1))).toBeNull()
  expect(speechSampleMime(clip)).toBe("audio/ogg")
})
