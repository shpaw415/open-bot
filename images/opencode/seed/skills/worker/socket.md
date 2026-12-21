# Live plugin rooms

Use `examples/live-room/`. Keep the [room handler](rooms.md) unchanged. Add this exact `worker.socket` declaration alongside `worker.objects` and verify `descriptor.socket` after review.

```json
{"path":"/rooms","protocol":"openbot.rooms.v1","binding":"ROOMS","commands":{"increment":{"amount":"integer"}},"events":{"count":{"value":"integer"}}}
```

Open Bot renders the client, authenticates the owner and manages connections and replay. The Worker receives only authorized operations and alarms. Never open a desktop test socket, pass credentials in URLs or add a socket server to the handler. Standalone sites have a [different socket](live.md).

For an isolated owner walkthrough, confirm approval for the live revision and grant room access with reset permission. Use **Join room** with the same room name in two browser profiles signed into the same owner account. **Add 1** should update both profiles. The example resets after 60 seconds of inactivity.

On reconnect, the host replays absolute counts in groups of up to eight, with a cursor for the final commit. A sleeping runtime can restart on the next command. Check queued bytes and active connections in the panel. **Disconnect client** ends one session and permits rejoin. Revoke the room grant to close access for both sessions and pause the alarm. Adding a socket to a counter requires review and renewed approval.
