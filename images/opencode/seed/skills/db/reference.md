# `ob-db` Reference

Full command flags, SSE event format, and SQL constraints for Team Pack shared SQLite databases (`resources.databases[]`).

## Commands

- `ob-db list`
  - Returns `{ databases: [{ packId, packName, dbId, name, description, scope, groupId?, plugins?, tables }] }`.
- `ob-db state PACK_ID DB_ID`
  - Returns `{ schema, cursor, floor, binding, shared: true, database }`.
- `ob-db query PACK_ID DB_ID SQL [PARAMS_JSON] [--limit N] [--objects]`
  - Runs one screened `SELECT` (or `WITH … SELECT`), up to 1,000 rows (`--limit` caps further).
  - Returns `{ columns, rows }` by default, or an array of `{ col: value }` objects with `--objects`.
- `ob-db exec PACK_ID DB_ID SQL [PARAMS_JSON] [--source TAG] [--op-id ID]`
  - Runs one screened `INSERT` / `UPDATE` / `DELETE` / `REPLACE` on declared tables.
  - Returns `{ seq, results: [{ changes, lastInsertRowid }], tables }`.
- `ob-db tx PACK_ID DB_ID STMTS_JSON|- [--source TAG] [--op-id ID]`
  - Runs 1–32 statements atomically (`[{"sql":"...","params":[...]}]`; pass `-` to read from stdin).
  - Returns `{ seq, results, tables }`.
- `ob-db pull PACK_ID DB_ID [--since N] [--limit N]`
  - Fetches ordered change log entries after cursor `N` (default `limit=200`): `{ entries, cursor, more }`.
- `ob-db watch PACK_ID DB_ID [--tables t1,t2] [--since N] [--exclude-source TAG] [--once] [--timeout SEC]`
  - Streams live `change` events from `/api/pack-db/:packId/:dbId/events` as NDJSON lines:
    `{"packId":"...","dbId":"...","seq":7,"tables":["tasks"],"actor":"...","source":"...","at":1734600000}`
  - `--since N` triggers an immediate catch-up `change` event (`"catchUp": true`) if the DB cursor is already ahead of `N`.
  - `--tables t1,t2` filters notifications to writes touching those tables.
  - `--exclude-source TAG` skips events produced by writes tagged with `--source TAG` (loop prevention).
  - `--once` exits `0` after the first `change` line; access revocation prints the error on stderr and exits `3`.

## Screened SQL limits

- Positional `?` parameters only (≤64 params, SQL ≤8,000 chars).
- No DDL (`CREATE`/`ALTER`/`DROP`), `PRAGMA`, `ATTACH`, or `_ob_*` tables.
- Max 32 statements, 2,000 changed rows, and 1 MB of row changes per write; 64 KB per value; 64 MiB per SQLite file; 5 s statement timeout.
- Track the latest `seq` cursor and catch up with `ob-db pull --since SEQ` after reconnects.
