# Versioned plugin services

Plugin API 1.4.0 lets a single plugin release serve multiple generations of an interface. [Accounting 3.0.0](../examples/plugin-services/accounting/open-bot.plugin.json) implements both `accounting.v1` and `accounting.v2`. [Invoicing](../examples/plugin-services/invoicing/server.ts) calls the old fixed-rate quote and the new configurable quote concurrently.

Use [plugin dependencies](plugin-dependencies.md) when a specific plugin release must be present. Use a service import when a compatible provider can implement a contract. These choices are independent. Overriding a dependency or rolling back a package never approves a service call. The account still has one installed release per plugin ID.

## Try the example on a personal instance

This pilot is off by default. Use only trusted, operator-reviewed code. It requires a Linux amd64 Docker host with resource limits enabled. Control launches each provider call in a fresh Supabase Edge Runtime container. A request never downloads images.

1. Provision the pinned runtime image on the control plane's Docker host.

   ```sh
   docker pull --platform linux/amd64 supabase/edge-runtime@sha256:4d50831a5151f3c35a984c0ff939051634b24800e5d9e1093efc3395d34746f2
   ```

2. Review the manifest and each worker. From the repo root run `bun scripts/plugin-dev.ts test examples/plugin-services/accounting`. In a desktop checkout use `ob-plugin test DIR`. The static report lists each interface, method and source pin without executing the module.
3. Set `OPEN_BOT_SERVICE_WORKERS` in the control environment to the comma-separated `workers[].pin` values. Each pin is `plugin-id@version/entry.ts=sha256` with the full lowercase digest of the exact source bytes. Recreate control after changing the setting. All entries must be pinned to install the provider. Removing a pin blocks calls to that entry. Revoke grants too if the change should be permanent.
4. Install the two example folders as local plugins in the same account. Follow the normal review workflow for agent installs. Local service consumers run from a frozen snapshot. Reinstall to pick up edits.
5. In Plugins, open **Services and permissions** for Invoicing. Review the input and output fields and select Accounting for each of `LEGACY` and `CURRENT`. Click **Authorize these methods** for each. Only the account owner can do this. `ob-plugin services` lists choices and existing grants.
6. The private page server's owner route `GET /api/quotes` returns `{"legacy":{"total":1100},"current":{"total":1150}}`. Revoke one binding and the request fails. Select and approve a replacement to change providers. There is no automatic fallback.

## Contract and authority

Declare `compatibility.minApiVersion` of at least `1.4.0`. A private page server can declare up to eight `services.imports`. Each binding names a versioned interface and the exact methods it needs. An owner route calls `await ctx.services.call("LEGACY", "quote", { cents: 1000 })`. The host resolves the provider. The caller supplies no URL, account or provider credential.

A dedicated provider declares up to eight `services.exports`. Each points at a non-executable, non-vendored `files[].name` containing a standalone TypeScript module of at most 128 KiB. Its default export is an object of named functions. There are at most 16 methods per interface and 24 fields per input or output. Fields are required strings, finite numbers or booleans. Extra fields are refused. A provider can offer additional methods, but every requested method must match the interface major, name and both field maps. A breaking change needs a new interface major.

The dashboard uses `GET /api/plugins/services` and submits the displayed choice revision and current grant ID to `PUT /api/plugins/services`. A stale change returns 409. Control accepts `POST /api/plugins/services/call` only from the current consumer page token. It checks account, enabled installations, revisions, contract, approved source, runtime image and grant before dispatch and before returning data. Revoking or replacing a grant cancels outstanding calls. Disabling, reinstalling or removing either plugin clears its grants. Automatic updates pause for bound plugins. Review and authorize again after a manual change.

## Operational limits

- Providers are local only. Marketplace publication and Team Pack distribution of providers are refused. Team mode blocks service execution. Marketplace consumers use the same explicit grant flow.
- The calling page server needs the desktop. The provider runs independently with no desktop mount, external networking, persistent storage, forwarded credentials or delegation. Worker code can see the supplied input. Only approve providers you trust with those fields.
- Request and result limits are 32 KiB each. Control admits 60 calls per minute and two concurrent calls per account, eight concurrent calls per process. Each container runs as a non-root user with a read-only root, 32 MiB scratch space, one CPU, 384 MiB memory and a nine-second process deadline. The worker has a three-second deadline. Missing runtime, timeouts and invalid responses fail the call.
- Ship control, dashboard, plugin-kit and marketplace validation together. Refresh the desktop image for the server SDK, CLI and seed guides. Check any plugin with a maximum host API below 1.4.0. Grants use per-account settings and frozen sources use the install log. No database migration is needed.

Run `TEST_SERVICE_DOCKER=1 bun test apps/control/src/plugin-services` with the image provisioned. Run the plugin-kit, plugin-server, dashboard service rendering and CLI suites separately.
