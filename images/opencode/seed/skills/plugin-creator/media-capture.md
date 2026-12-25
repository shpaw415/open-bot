# Camera, microphone and screen sharing

Use `navigator.mediaDevices` in the **browser UI** of a `kind: "app"` tab. The user's browser supplies the devices. The Bun page server and the agent's Linux desktop have no role in capture. `permissions.voice` and `openbot.voice` are for voice assistant sessions. Raw capture needs no extra manifest permission.

In a sandboxed frame, OpenBot handles consent and relays a real `MediaStream` over WebRTC. A dedicated pages origin can use native browser permissions. The calls below work in either case. Leave frame messages and peer connections to the host. The bridge returns `[]` from `enumerateDevices()`, so keep Start available even when that list is empty.

## Four capture examples with shared controls

In the scaffold's `server/index.html`, replace the sample status paragraph with these controls. Keep the existing module script for `./app.ts`. This demo previews video locally and reports when the microphone is active. The muted preview prevents audio feedback. Nothing is recorded or uploaded.

```html
<fieldset id="sources">
  <legend>Start a local preview</legend>
  <button type="button" id="camera">Camera</button>
  <button type="button" id="mic">Microphone</button>
  <button type="button" id="both">Camera and microphone</button>
  <button type="button" id="screen">Screen sharing</button>
</fieldset>
<button type="button" id="stop" disabled>Stop</button>
<p id="capture-state" role="status">Ready</p>
<video id="preview" autoplay muted playsinline hidden style="max-width:100%"></video>
```

Replace the scaffold demo in `server/app.ts` with this code. Keep only the buttons and matching `bind` calls your app needs. Request the smallest device combination that serves the user's action.

```ts
const sources = document.querySelector<HTMLFieldSetElement>("#sources")!
const stopButton = document.querySelector<HTMLButtonElement>("#stop")!
const state = document.querySelector<HTMLElement>("#capture-state")!
const preview = document.querySelector<HTMLVideoElement>("#preview")!
let active: MediaStream | undefined
let generation = 0

function release(stream: MediaStream) {
  for (const track of stream.getTracks()) track.stop()
}

function finish(message = "Stopped") {
  generation++
  if (active) release(active)
  active = undefined
  preview.srcObject = null
  preview.hidden = true
  sources.disabled = false
  stopButton.disabled = true
  state.textContent = message
}

function bind(id: string, capture: () => Promise<MediaStream> | undefined) {
  const button = document.querySelector<HTMLButtonElement>(id)!
  button.onclick = async () => {
    if (sources.disabled) return
    const request = ++generation
    sources.disabled = true
    state.textContent = "Waiting for permission…"
    try {
      const pending = capture()
      if (!pending) return finish("This browser cannot start that capture.")
      const stream = await pending
      if (request !== generation) return release(stream)
      active = stream
      for (const track of stream.getTracks()) {
        track.onended = () => {
          if (active === stream) finish("Capture ended")
        }
      }
      preview.hidden = stream.getVideoTracks().length === 0
      if (!preview.hidden) preview.srcObject = stream
      stopButton.disabled = false
      state.textContent = button.textContent + " active"
    } catch {
      if (request === generation) finish("Capture didn't start. Check browser permissions or reopen the app if you denied access.")
    }
  }
}

const devices = navigator.mediaDevices
bind("#camera", () => devices?.getUserMedia?.({ video: { width: { ideal: 1280 } } }))
bind("#mic", () => devices?.getUserMedia?.({ audio: { echoCancellation: true } }))
bind("#both", () => devices?.getUserMedia?.({ video: true, audio: true }))
bind("#screen", () => devices?.getDisplayMedia?.({ video: true }))
stopButton.onclick = () => finish()
window.addEventListener("pagehide", () => finish())
```

## Consent and cleanup

- Call capture directly from a user action. Each screen share needs a fresh click and source selection. For optional shared audio, pass `audio: true` alongside `video: true` to `getDisplayMedia` and handle an empty `getAudioTracks()`. Screen audio and microphone input are separate.
- Pass constraints to `getUserMedia`. The dashboard applies them at the source. Check the actual preview dimensions if resolution matters.
- A visible, interactive app can start capture without a dashboard prompt if the browser already grants the dashboard access to every requested camera and microphone. Always show an active capture indicator and a Stop control.
- Classic remembers explicit approval or denial for each device combination in the current app tab. Close and reopen the tab to reconsider a denial. Desktop clears the decision when the window loses focus.
- Keep the original promise pending through the dashboard's **Retry** flow. On denial, cancellation or expiry, show a visible fallback and wait for a new click. Never auto-request on load, restore or a timer.
- Stopping video leaves audio running. The example ends the whole session when any source ends, including when the user stops sharing in the browser. For independent controls, stop only the selected track and keep the other one's live indicator visible. Call `finish()` on component teardown too. It discards late results.
- Explain recording, storage and transmission before adding any of them. Keep a visible Stop control and localize labels and status messages with the rest of the app.

## Verify capture

1. In `ob-plugin dev`, media requests simulate denial. Check the visible error and that controls re-enable without another prompt.
2. In an installed app, let the user approve access or use simulated hardware in a test browser. Check each supported combination, dashboard Retry and cancellation. Verify a video preview actually plays and microphone-only mode stays silent.
3. Stop combined capture and verify both devices are released. End sharing from the browser, then start again and check for a new picker. Test closing the app during a pending request. For Desktop Mode, also switch windows and verify a fresh request after access is revoked.
