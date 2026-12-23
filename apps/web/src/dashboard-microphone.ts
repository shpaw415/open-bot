// A dashboard dictation take is exclusive within this shell, including while
// getUserMedia is pending. Existing non-dashboard captures keep their behavior.
type Capture = { dashboard: boolean; stream?: MediaStream }
const captures = new Set<Capture>()

export function microphoneAvailable(dashboard: boolean) {
  for (const item of captures) {
    if (
      item.stream &&
      !item.stream
        .getTracks()
        .some((t) => t.kind === "audio" && t.readyState === "live")
    ) {
      captures.delete(item)
    } else if (dashboard || item.dashboard) return false
  }
  return true
}

export async function coordinatedCapture(
  constraints: MediaStreamConstraints,
  dashboard = false,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted()
  if (!constraints.audio)
    return navigator.mediaDevices.getUserMedia(constraints)
  if (!microphoneAvailable(dashboard)) throw new Error("Microphone in use")
  const item: Capture = { dashboard }
  captures.add(item)
  // getUserMedia itself cannot be aborted. Relinquish the pending reservation
  // immediately, then dispose the abandoned stream when the user responds.
  const cancel = () => captures.delete(item)
  signal?.addEventListener("abort", cancel, { once: true })
  try {
    const stream = await navigator.mediaDevices.getUserMedia(constraints)
    if (signal?.aborted) {
      for (const track of stream.getTracks()) track.stop()
      signal.throwIfAborted()
    }
    item.stream = stream
    return stream
  } catch (error) {
    cancel()
    throw error
  } finally {
    signal?.removeEventListener("abort", cancel)
  }
}
