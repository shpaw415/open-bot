// The dashboard owns the source devices. Query its live permissions without
// opening hardware or treating a browser grant as a saved app decision.
export async function browserAllowsCapture(request: MediaStreamConstraints) {
  const names: PermissionName[] = []
  if (request.audio) names.push("microphone")
  if (request.video) names.push("camera")
  if (!names.length) return false
  try {
    const permissions = await Promise.all(
      names.map((name) => navigator.permissions.query({ name })),
    )
    return permissions.every((permission) => permission.state === "granted")
  } catch {
    // Some browsers expose Permissions but reject camera or microphone queries.
    return false
  }
}

// Non-trickle ICE: hold the SDP until candidates are in (bounded — a fake or
// broken PC must not hang the bridge; 3 s because a truncated candidate set
// is how the loopback goes one-way and the app hears silence).
function iceComplete(pc: RTCPeerConnection): Promise<void> {
  if (pc.iceGatheringState === "complete") return Promise.resolve()
  return new Promise((resolve) => {
    const done = () => {
      pc.removeEventListener("icegatheringstatechange", onChange)
      clearTimeout(timer)
      resolve()
    }
    const onChange = () => {
      if (pc.iceGatheringState === "complete") done()
    }
    const timer = setTimeout(done, 3000)
    pc.addEventListener("icegatheringstatechange", onChange)
  })
}

// One relay owns the original tracks, even if a device disappears or the
// browser never completes SDP exchange. Only the owner removes it from the tab.
export class MediaRelay {
  private readonly pc = new RTCPeerConnection()
  private readonly tracks: Set<MediaStreamTrack>
  private readonly deadline = setTimeout(() => this.end(), 15_000)
  private closed = false
  private answered = false

  constructor(
    private readonly stream: MediaStream,
    private readonly send: (message: Record<string, unknown>) => void,
    private readonly end: () => void,
  ) {
    this.tracks = new Set(stream.getTracks())
  }

  private state = () => {
    if (this.closed) return
    this.send({
      type: "media-track-state",
      tracks: [...this.tracks].map(({ kind, muted, enabled }) => ({
        kind,
        muted,
        enabled,
      })),
    })
  }

  private ended = (event: Event) => {
    const track = event.target as MediaStreamTrack
    if (!this.tracks.has(track)) return
    // Partial release is meaningful only once the peer has the stream.
    if (this.pc.connectionState !== "connected") return this.end()
    this.send({ type: "media-ended", kind: track.kind })
    this.release(track.kind)
  }

  private stop(track: MediaStreamTrack) {
    this.tracks.delete(track)
    track.removeEventListener("mute", this.state)
    track.removeEventListener("unmute", this.state)
    track.removeEventListener("ended", this.ended)
    track.stop()
  }

  release(kind: string) {
    for (const track of this.tracks) {
      if (track.kind === kind) this.stop(track)
    }
    if (!this.tracks.size) this.end()
  }

  close() {
    if (this.closed) return
    this.closed = true
    clearTimeout(this.deadline)
    this.pc.onconnectionstatechange = null
    try {
      this.pc.close()
    } catch {}
    for (const track of this.tracks) this.stop(track)
  }

  async offer() {
    const pc = this.pc
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === "connected") clearTimeout(this.deadline)
      if (["failed", "disconnected", "closed"].includes(pc.connectionState))
        this.end()
    }
    for (const track of this.tracks) {
      if (track.readyState === "ended") throw new Error("Capture ended")
      track.addEventListener("mute", this.state)
      track.addEventListener("unmute", this.state)
      track.addEventListener("ended", this.ended)
      pc.addTrack(track, this.stream)
    }
    await pc.setLocalDescription(await pc.createOffer())
    await iceComplete(pc)
    if (this.closed) return
    if (!pc.localDescription) throw new Error("no local description")
    this.send({ type: "media-offer", sdp: pc.localDescription.sdp })
    this.state()
  }

  async answer(sdp: string) {
    if (this.closed || this.answered) return
    this.answered = true
    try {
      await this.pc.setRemoteDescription({ type: "answer", sdp })
    } catch {
      if (!this.closed) this.end()
    }
  }
}
