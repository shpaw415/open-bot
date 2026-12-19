---
name: db
description: Query, write, pull, and watch Team Pack shared SQLite databases with ob-db.
---

# Pack Shared SQLite Databases (`ob-db`)

Use `ob-db` in Team mode for shared SQLite databases declared under Team Pack `resources.databases[]`. For creating or changing pack database config/scopes, load `pack`. For full flags, SSE event format, loop prevention, and SQL limits, read `~/.config/opencode/skills/db/reference.md` on demand.

## Quick commands

- `ob-db list` — list accessible pack databases
- `ob-db state PACK_ID DB_ID` — schema, tables, cursor, scope
- `ob-db query PACK_ID DB_ID SQL [PARAMS_JSON] [--limit N] [--objects]` — screened `SELECT`
- `ob-db exec PACK_ID DB_ID SQL [PARAMS_JSON] [--source TAG] [--op-id ID]` — screened write
- `ob-db tx PACK_ID DB_ID STMTS_JSON|- [--source TAG] [--op-id ID]` — atomic 1–32 writes
- `ob-db pull PACK_ID DB_ID [--since N] [--limit N]` — incremental change log
- `ob-db watch PACK_ID DB_ID [--tables t1,t2] [--since N] [--exclude-source TAG] [--once] [--timeout SEC]` — live NDJSON change stream (exits `3` on revocation)

## Guardrails

- Shared data is visible to authorized team members and plugins — confirm before publishing private data; never store secrets, tokens, or passwords.
- Avoid write loops: tag writes with `--source <tag>` and pass `--exclude-source <tag>` on `watch`.
- Keep waits bounded (`--once --timeout SEC` in turns; use `ob-process` for long-lived watchers).
