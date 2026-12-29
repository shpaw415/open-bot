// Close through the browser protocol so Chromium flushes the cookie database
// and DOM storage before releasing a named profile. Never force a hung writer.
const address = process.argv[2]
if (
  !/^ws:\/\/127\.0\.0\.1:92(?:2[4-9]|3[01])\/devtools\/browser\/[a-f0-9-]+$/.test(
    address ?? "",
  )
)
  process.exit(1)
const socket = new WebSocket(address)
setTimeout(() => process.exit(1), 3000)
socket.onopen = () => {
  socket.send(JSON.stringify({ id: 1, method: "Browser.close" }))
}
socket.onmessage = (message) => {
  const reply = JSON.parse(String(message.data))
  if (reply.id === 1) process.exit(reply.error ? 1 : 0)
}
socket.onerror = () => process.exit(1)
socket.onclose = () => process.exit(0)
