# Browser conversation SQLite and delta synchronization

The dashboard keeps a persistent, per-account SQLite cache of each conversation
the reader opens. Both the main chat and council member transcripts use it.

## Conversation exports

Chat and History use the authenticated `GET /api/opencode/session/:id/export`
route. Control projects one full desktop or sandbox snapshot independently of
the local cache. By default it returns the `transcript-v1` JSON format. Only an
explicit `X-Open-Bot-Conversation-Export: diagnostics-v1` request adds tool
results and their attachments. These may contain secrets. Neither mode exports
system fields, synthetic memory parts, raw form continuations, reasoning or
tool inputs. Personal details written in ordinary messages remain visible.
The dashboard checks the applied mode in the response header before download
and refuses an unversioned response. Passive proxy reads cannot export.

Ship control and the dashboard together and rebuild the desktop image for
the updated plugin verification instructions. Reload open tabs. No migration
is needed. Existing downloaded files still contain their original data.

## Loading and storage

- `apps/web/src/conversations.tsx` owns one `ConversationStore` for the signed-in
  account. Switching accounts disposes the old worker, pending requests, and
  memory snapshots. SQLite databases are separated by origin and user id.
- `message-db.worker.ts` runs pinned `wa-sqlite` 1.0.0 with its
  `IDBBatchAtomicVFS`: actual SQLite pages are persisted in IndexedDB. It needs
  neither SharedArrayBuffer nor COOP/COEP headers. Web Locks coordinate tabs.
- `message-db-engine.ts` owns SQL, canonical message versions, order, and paging.
  Writes commit message bodies and synchronization state in one transaction.
  Message JSON parsing and hashing run outside the UI thread.
- A reopened thread waits for server validation before showing cached messages.
  Failed syncs can still recover local history. On a cold cache the
  newest 100 messages arrive first; older history backfills in bounded batches
  (up to 1,000 bodies, approximately 2 MB, except an individually larger message).
  The interface still renders a window and loads older rows as the reader
  scrolls. Older-page reads use SQLite and can proceed as soon as their batch
  lands, without waiting for the rest of the history.
- Local state is a cache. If workers or persistent storage are unavailable,
  the dashboard falls back to the existing bounded HTTP message pages.

The web dev/build scripts generate `/message-db/v1/worker.js` and the WASM asset.
The worker revalidates with an ETag; the pinned WASM is long-cacheable. Bump the
asset version/path when changing the pinned WASM build.

## Synchronization protocol

`POST /api/opencode/session/:id/message/sync` is session-cookie authenticated,
routed to the same user's desktop or sandbox as the ordinary message endpoint.
`apps/control/src/messages-sync.ts` implements the protocol; the shared wire
types and SHA-256 canonicalization live in `packages/message-sync/index.ts`.

1. **Unchanged snapshot:** the browser sends only its committed conversation
   digest. A match returns `{digest, unchanged: true}` with no message bodies
   or message-id inventory (94 JSON bytes with a SHA-256 digest).
2. **Changed snapshot:** the server requests a compact `known: [[id, version]]`
   manifest. The browser sends one only when needed. A cold cache sends an
   empty manifest directly. Message versions cover the complete trimmed
   message, so historical edits, finished tool parts, and removed parts are
   detected as well as appends.
3. **Delta:** only missing or different message bodies are returned. An ordered
   `[id, isUser]` inventory is sent only when membership, order, or roles differ;
   it reconciles deletions and maintains absolute user-message receipt offsets.
4. **Backfill:** the reply lists remaining missing/changed ids. Subsequent
   requests ask for those ids in bounded batches. When a reply includes a
   `backfill` handle, send it only with `want` and the matching `orderDigest`.
   Control keeps the undelivered, trimmed bodies for up to 30 seconds, scoped
   to the account, thread, daemon kind, address and authorization. Each id is
   consumed once. The process holds at most 16 snapshots with a 64 MiB budget
   and a 32 MiB per-snapshot cap. Missing, expired or mismatched handles
   fall back to a fresh read. Live message events end browser reuse.
5. **Verification:** SQLite computes its digest from versions actually committed
   locally, never blindly adopts the server digest during a partial backfill.
   After cached batches the browser checks again against a fresh daemon read
   to catch changes made during the download.

Responses are `no-store`; invalid manifests and oversized request bodies are
rejected. Existing GET paging/full-array callers remain supported. The upstream
OpenCode API still requires a full message-list fetch for a fresh digest.
For a local desktop or sandbox, an uninterrupted cold sync that fits the cache
needs two such reads across multiple batches, including final verification when
history is unchanged. The [assigned desktop pilot](node-supervision.md#dashboard-history-pilot)
reads each batch through its coordinator and never uses a local cache handle.

## Live updates and recovery

The shared `/api/events` WebSocket persists absolute message-info, part-update,
part-removal, and message-removal events once, including for cached threads that
are not currently visible. The worker applies each batch in event order and
hashes and writes each changed message once. A deletion clears pending edits
before any later recreation of the same id. The visible
transcript continues to apply events immediately, without serializing its whole
window on every token. A deleted thread removes its cached SQL rows.

Sync requests are shared by concurrent views of the same thread. Live events
received during an HTTP request are replayed after its SQL transaction so that
a late response cannot roll streamed text back. Generation checks prevent a late
database read from painting over a newer visible event or another account.

Normal socket closure uses the existing exponential reconnect. A heartbeat
watchdog additionally retires silent half-open sockets after 90 seconds (the hub
pings every 30 seconds). Reconnection, upstream recovery, returning to a visible
tab, and browser `online` all trigger delta reconciliation. While disconnected,
the existing 30-second poll provides a recovery backstop. Network failures keep
the cached transcript available.

## Verification and deployment

- `message-db-engine.test.ts`: real SQLite transactions, persistent state reuse,
  partial backfills, paging/receipt offsets, historical edits, removal, canonical
  versions, live-event replay, and rollback.
- `conversation-store.test.ts`: one shared sync for split panes, cache-first
  reopen, no duplicate body transfer during backfill, offline recovery, and
  deletion during an in-flight request.
- Control `messages-sync.test.ts`: protocol validation, unchanged/known payloads,
  authenticated daemon requests, output trimming before hashing, and no-store.
- `hooks.render.test.tsx`: closed-socket reconnect and silent-socket recovery.
- Also verified with a real headless Chrome worker/IndexedDB fixture: 275 messages
  persisted through worker restart; unchanged sync returned 94 bytes and zero
  bodies; a historical edit plus an append returned two bodies, while a deletion
  reconciled through the order inventory. Account isolation and two concurrent
  workers sharing one account database passed. In a separate synthetic 4,000-message
  conversation (about 8 MB of text), the latest page painted in about 408 ms and
  the remaining history backfilled in the background in about 11 seconds on the
  local fixture. These timings are fixture measurements, not a production SLA.

Deploy the **control plane and web bundle together** (instance update). No server
schema migration or desktop image rebuild is needed for conversation sync.
