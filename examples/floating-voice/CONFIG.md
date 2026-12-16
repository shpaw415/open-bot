# Floating Voice

Install with `ob-plugin install --path /absolute/path/to/floating-voice`. Expand the floating orb or open Apps → Floating Voice. Tap the orb in the panel to play a simulation without a microphone or credits. Only the sample opens the transcript modal.

When available, **Try live voice** requests up to one minute of presentation coaching. Review the price, microphone use and optional transcript sharing in Open-bot. End the call from either interface. The example only displays the latest shared line in memory and clears it when the session ends. A declined or unavailable call leaves the simulation usable.

## `window.openbot.voice` in a dashboard page

Declare `dashboard.pages.entry` and `permissions.voice: true`. The install grant permits requests; the host manages approval for each call. After `await openbot.system.info()`, check `openbot.supports('voice.start')`. `await openbot.voice.availability()` returns only `available`, `billing`, `creditsPerMinute`, `maxDurationSeconds`, `personality` and `language`. Handle missing support, unavailability and rejected promises.

```js
// From a user action, after displaying the offer:
const session = await window.openbot.voice.start({
  personality: 'user', language: 'auto', instructions: 'Keep replies short.', maxDurationSeconds: 60,
})
const off = session.on('transcript', ({ role, text }) => { output.textContent = `${role}: ${text}` })
session.on('ended', () => { off(); output.textContent = '' })
stopButton.onclick = () => session.stop()
```

Use the user's personality and automatic language. Instructions and a positive whole-second duration cap are optional. `on` returns an unsubscribe function. Events are `listening`, `speaking`, `thinking`, `interrupted`, `audioLevel` (number), `transcript` (shared user or assistant text), `error` and `ended`. Controls: `mute()`, `unmute()`, `interrupt()`, `stop()`. No provider credentials, audio stream, tools or chat history cross this API. Suspension, navigation or losing permission ends the session. Never replay a start on resume or after a timeout.
