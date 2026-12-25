import { coordinatedCapture } from "./dashboard-microphone"

export async function recordSample(signal: AbortSignal, started: () => void) {
  if (
    !navigator.mediaDevices?.getUserMedia ||
    typeof MediaRecorder === "undefined"
  )
    throw new Error(
      "Microphone recording requires HTTPS and a supported browser.",
    )
  const stream = await coordinatedCapture({ audio: true })
  try {
    signal.throwIfAborted()
    const recorder = new MediaRecorder(stream)
    const chunks: Blob[] = []
    return await new Promise<Blob>((resolve, reject) => {
      function stop() {
        if (recorder.state !== "inactive") recorder.stop()
      }
      recorder.ondataavailable = (e) => chunks.push(e.data)
      recorder.start()
      started()
      const timer = setTimeout(stop, 3000)
      signal.addEventListener("abort", stop)
      function cleanup() {
        clearTimeout(timer)
        signal.removeEventListener("abort", stop)
      }
      recorder.onerror = () => {
        cleanup()
        reject(new Error("Recording failed."))
      }
      recorder.onstop = () => {
        cleanup()
        resolve(new Blob(chunks, { type: recorder.mimeType }))
      }
    })
  } finally {
    for (const track of stream.getTracks()) track.stop()
  }
}
