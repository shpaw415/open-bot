# `@open-bot/plugin-server`, Testing Harness & `ob-plugin dev` Reference

Read when you need extra `@open-bot/plugin-server` exports, harness options, runtime headers/env vars, or advanced `ob-plugin dev` control endpoints.

## Runtime env vars & headers

- **Env vars on installed page servers:** `OPEN_BOT_PAGE_PORT`, `OPEN_BOT_PAGE_TOKEN`, `OPEN_BOT_PAGE_OWNER_TOKEN`, `OPEN_BOT_PAGE_UI`, `OPEN_BOT_CONTROL_URL`, `OPEN_BOT_PLUGIN_ID`, `NODE_ENV=production` (`ob-plugin compat-test` sets `OPEN_BOT_PLUGIN_COMPAT_MODE=1` so `servePlugin` captures `app` zero-port without binding or running `onStart`).
- **Headers:** `x-open-bot-context` (`ctx.contextId`), `x-open-bot-language` (`ctx.lang`), `x-open-bot-thread`, `x-open-bot-thread-title`, `x-open-bot-thread-persona`, plus authoritatively resolved `x-open-bot-thread-folder-id`, `x-open-bot-thread-folder`, `x-open-bot-thread-project`, `x-open-bot-thread-project-id`, `x-open-bot-thread-project-name`, `x-open-bot-thread-project-inherited` (`"1"|"0"`). Title/persona/folder/project-name are percent-encoded; `ctx.thread` decodes them automatically. Same fields arrive as `?obthread`, `?obtitle`, `?obpersona`, `?obaction`, `?obplugin`, `?obfolderid`, `?obfolder`, `?obproject`, `?obprojectid`, `?obprojectname`, `?obprojectinherited`, `?obparams`, `?obtheme`, `?obembed=1` on document requests.

## Extra `@open-bot/plugin-server` exports & semantics

- **Body/HTTP helpers:** `readBoundedText(req, maxBytes)` (use for plain-text/webhook reads; `ctx.json<T>(maxBytes?)` parses request JSON — for JSON responses use `Response.json(...)`), `readBoundedJson`, `parseThreadHeaders`, `createSseResponse`, `withCors`, `allowHeadersFor`, `BLOCKED_CORS_HEADERS`.
- **Auth & config helpers:** `classifyCaller`, `hasHookAuth`, `hasMiddlewareAuth`, `isConfiguredToken`, `safeTokenEqual`, `readTokenEnv`, `scrubSecrets`, `createConfigStore`, `resolveConfigPath`, `resolveDataDir`, `collectVaultSecrets`.
- **Factories & handler:** `createPluginDbClient`, `createPackDbClient`, `createOpenbotClient`, `createHooksRequestHandler`, `createMessagesRequestHandler`, `createPluginHandler(specOrDef, runtimeEnv?)`, `SERVER_FRAMEWORK_VERSION`, `isPluginServerDefinition`.
- **Routing & lifecycle details:** `:param` matches `^[A-Za-z_][A-Za-z0-9_]*$`; static routes beat dynamic; `HEAD` falls back to `GET`; trailing slashes normalize; any `content-type: text/event-stream` response disables Bun's idle timeout; `ws.upgrade(ctx, req)` return value populates `ws.data.custom` (throwing in `open`/`message` closes `1011`); if `onStart` rejects in `servePlugin`, the server stops and exits with code `1`.

## `selfTest(t)`, `createPluginTestHarness` & `verifyPluginServer`

- `PluginSelfTestContext` (`t`): `t.pluginId`, `t.pageToken`, `t.ownerToken`, `t.handler` (live `PluginHandler`), `t.fetch(path, { auth?: "none"|"page"|"owner"|"hook"|"middleware", method?, headers?, body?, lang?, contextId?, thread? })`, `t.mockDb(fn)`, `t.mockInteractions(fn)`, `t.seedConfig(doc)`, `t.check(name, fn)`, `t.assert(cond, msg?)`, `t.assertEqual(a, b, msg?)`.
- `createPluginTestHarness(app, opts?)`: `opts` supports `{ pluginId?, env?, config?, db?, interactions?, pollIntervalMs? }`; harness exposes `checks`, `tempDir`, `configPath`, `dataDir`. *(Note: `t.mockDb` intercepts `/api/plugins/db/{query,exec}`; for `/api/plugins/pack-db/*` or SSE `/events`, pass a custom `fetchImpl`.)*
- `verifyPluginServer(app, opts?)`: accepts `HarnessOptions & { runSelfTest?: boolean }`, returns `{ ok, frameworkVersion, checks, durationMs }`.

## `ob-plugin dev` control & state endpoints

For a receipt with `mode: "theme"`, use the [theme studio controls](../testing.md#test-a-theme-before-installation). The following endpoints are for the framed app simulator.

- CLI flag: `ob-plugin dev DIR [--port N]`.
- `GET <base>state`: returns `{ state, routes }`.
- `POST <controlUrl>`: accepts `tab`, `path`, `actionId`, `reload`, `authMode` (`"owner"|"public"|"expired"`), `language`, `theme` (`"light"|"dark"`), `palette` (declared theme ID or `""` for the built-in palette), `thread`, `viewport`, `stageOnly`, and `permissions` (`storage`, `database`, `modal`, `floating`, `vault`, `resources`, `media`, `presence` as `"allow"|"cancel"|"deny"`, plus `agent: "sent"|"queued"|"deny"`).
