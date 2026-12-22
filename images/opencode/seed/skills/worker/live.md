# Member WebSocket for a standalone site

Use `examples/field-notes-live/public/index.html` and `src/worker.ts` in that example. Keep the [site API](api.md) and add these top-level entries to `open-bot.app.json`, preserving any existing DB binding.

```json
{
  "bindings":{"ROOMS":{"kind":"durableObject","namespace":"rooms"}},
  "sockets":[{"path":"/live","binding":"ROOMS","access":"member"}]
}
```

The site has one counter named `main` across aliases and revisions. In the default handler, handle the reserved `increment` branch before parsing notes. Parse `{room,count,amount}` from `input.body`. Return only `{count: count + amount}`. Data is empty on live commands. Control verifies the sum, commits it and distributes updates. Plugin [room sockets](socket.md) have a different contract.

For the browser client use the exact site origin, `wss://` with path `/live`, and subprotocol `openbot.rooms.v1`. Require a member session even for a public site. Keep secrets out of URLs.

1. On hello send `{"type":"resume","cursor":null}` within ten seconds, or use the last applied cursor for this connection's room history. Apply a projection as a snapshot and batch events as absolute counts. Advance the cursor after applying the batch.
2. Wait for ready. Send `{"type":"increment","eventId":"sample-1","amount":1}` with a unique ID per command and amount 1–1,000. Match receipts by ID. On retry reuse that ID and amount. Stop on conflict. The latest 128 updates support replay and deduplication.
3. Send a frame at least every 45 seconds using `{"type":"ping"}` when idle. Resume and ping need no Worker. After logout, revocation, promotion or domain loss, check access again before reconnecting.
