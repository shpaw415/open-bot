// Check for a complete audio payload before reporting generation. The browser
// still handles decoding and the owner judges whether the sample sounds right.
export function speechSampleMime(bytes: Uint8Array) {
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const magic = data.toString("latin1", 0, 4)
  if (magic === "RIFF") return hasWaveData(data) ? "audio/wav" : null
  if (magic === "OggS") return hasOggAudio(data) ? "audio/ogg" : null
  return hasMp3Frame(data) ? "audio/mpeg" : null
}

function hasWaveData(data: Buffer) {
  if (data.toString("latin1", 8, 12) !== "WAVE") return false
  let alignment = 0
  for (let i = 12; i + 8 <= data.length; ) {
    const name = data.toString("latin1", i, i + 4)
    const size = data.readUInt32LE(i + 4)
    i += 8
    if (name === "data") {
      // Streaming encoders may use an unknown length.
      const length = size === 0xffffffff ? data.length - i : size
      return alignment > 0 && length >= alignment && i + length <= data.length
    }
    if (i + size > data.length) return false
    if (name === "fmt " && size >= 16) alignment = data.readUInt16LE(i + 12)
    i += size + (size & 1)
  }
  return false
}

function hasMp3Frame(data: Buffer) {
  let i = 0
  if (data.toString("latin1", 0, 3) === "ID3") {
    if (data.length < 10) return false
    // ID3v2 tag size uses four seven-bit bytes and excludes the header.
    for (const byte of data.subarray(6, 10)) {
      if (byte > 127) return false
      i = i * 128 + byte
    }
    i += 10
  }
  if (i + 4 > data.length || data[i] !== 0xff) return false
  const flags = data[i + 1]!
  if ((flags & 0xe6) !== 0xe2) return false // sync and Layer III
  const version = (flags >> 3) & 3
  const params = data[i + 2]!
  const rates =
    version === 3
      ? [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320]
      : [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160]
  const kbps = rates[params >> 4]
  const hz = [44100, 48000, 32000][(params >> 2) & 3]
  if (version === 1 || !kbps || !hz) return false
  const sampleRate = hz / (version === 3 ? 1 : version === 2 ? 2 : 4)
  const length = Math.floor(
    ((version === 3 ? 144000 : 72000) * kbps) / sampleRate,
  )
  return i + length + ((params >> 1) & 1) <= data.length
}

function hasOggAudio(data: Buffer) {
  for (let i = 0; i + 27 <= data.length; ) {
    if (data.toString("latin1", i, i + 4) !== "OggS" || data[i + 4] !== 0)
      return false
    const start = i + 27 + data[i + 26]!
    if (start > data.length) return false
    let end = start
    for (const size of data.subarray(i + 27, start)) end += size
    if (end > data.length) return false
    if (
      !i &&
      !["OpusHead", "\x01vorbis"].some(
        (tag) => data.toString("latin1", start, start + tag.length) === tag,
      )
    )
      return false
    // Header pages have granule position zero. A positive position means
    // this page completes at least one timed audio packet.
    if (i && end > start && data.readBigInt64LE(i + 6) > 0n) return true
    i = end
  }
  return false
}
