# Author a standalone site API

Use `examples/field-notes-live/open-bot.app.json` and `examples/field-notes-live/src/worker.ts` for the isolated pilot. For a plugin service call, use [webhook](webhook.md). Normal hosting accepts static archives only.

This API-only manifest needs no bindings.

```json
{
  "version": 1, "name": "greeting",
  "worker": {
    "entry": "./src/worker.ts",
    "routes": [{"method":"GET","path":"/api/hello","handler":"hello","access":"public"}]
  }
}
```

In `src/worker.ts` use a single offline default function. Keep it outside the optional asset root, strictly typed, UTF-8 and at most 64 KiB.

```ts
export default function handle(input: { handler: string; body: string; data: string }) {
  if (input.handler !== "hello") throw new Error("Unknown handler")
  return { greeting: "Hello" }
}
```

- Declare 1–8 exact GET or POST routes under `/api/` with 1–4 segments matching `[a-z][a-z0-9_-]{0,47}`. Handler names match `[a-z][a-zA-Z0-9_]{0,31}`. Avoid inherited object names and the reserved `increment`. No wildcards, query strings or implicit HEAD. Use `member` for restricted operations. A private site's public routes still require a site session.
- GET supplies `"{}"` as the body. POST requires same-origin JSON with an object body up to 8 KiB. Parse and validate fields before use. Return a JSON object or array up to 16 KiB and 16 levels deep. The host sets headers and disables caching.
- Optional top-level `"bindings":{"DB":{"kind":"sqlite","access":"read"}}` supplies a JSON array of strings in `input.data` up to 1,024 UTF-8 bytes. **Every HTTP route gets all notes, even public handlers.** Have the operator seed approved test notes for the correct owner and site via `db.sites.seed(owner, site, notes)` in the isolated harness. Unbound routes receive an empty string. No SQL handle, cookies, identity, secrets, AI, mail or desktop calls.

For private search on a public landing page, keep only the member POST route. Remove the example’s public `GET /api/notes`, its browser fetch and the handler fallback that returns all notes. Reject unknown handlers and empty queries. Confirm anonymous search fails and an [authorized viewer](access.md) sees only matches.

Package with GNU tar using `tar --format=ustar -cf build.tar open-bot.app.json src`. Include `public` only if declared. See [release](release.md) for operator approval.
