# Floating Voice

Install with `ob-plugin install --path /absolute/path/to/floating-voice`. Expand the floating orb or open Apps → Floating Voice. Tap the orb in the panel to play a simulation without a microphone or credits. Only the sample opens the transcript modal.

When available, **Try live voice** shows the current maximum duration and price for presentation coaching. Choose the time limit in Open-bot and review the cost, microphone use and optional transcript sharing before starting. End the call from either interface. The example only displays the latest shared line in memory and clears it when the session ends. A declined or unavailable call leaves the simulation usable.

## `window.openbot.voice` in a dashboard page

Declare `dashboard.pages.entry` and `permissions.voice: true`. The host asks for approval on each call. After `await openbot.system.info()`, check `openbot.supports('voice.start')`. `await openbot.voice.availability()` returns only `available`, `billing`, `creditsPerMinute`, `maxDurationSeconds`, `personality` and `language`. Handle missing support, unavailability and rejected promises.

```js
// From a user action, after displaying the offer:
const session = await window.openbot.voice.start({
  personality: 'user', language: 'auto', instructions: 'Keep replies short.',
})
const off = session.on('transcript', ({ role, text }) => { output.textContent = `${role}: ${text}` })
session.on('ended', () => { off(); output.textContent = '' })
stopButton.onclick = () => session.stop()
```

Use the user's personality and automatic language. Omit `maxDurationSeconds` from `start()` so the user can choose the duration within the host’s current offer. `on` returns an unsubscribe function. Events are `listening`, `speaking`, `thinking`, `interrupted`, `audioLevel` (number), `transcript` (shared user or assistant text), `error` and `ended`. Controls include `mute()`, `unmute()`, `interrupt()`, `stop()`. No provider credentials, audio stream, tools or chat history cross this API. Suspension, navigation or losing permission ends the session. Never replay a start on resume or after a timeout.
