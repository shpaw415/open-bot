# Standalone static websites

Stage 10 is an opt-in pilot for one trusted instance. Open Bot control serves ordinary HTML, CSS, JavaScript and other prebuilt files from its SQLite database. You can remove the project checkout, shut down the desktop and leave Supabase stopped. The control process, TLS proxy and DNS still need to be available. Public visitors need no account.

## Publish the example

Ask the operator to configure the [dedicated listener](#operator-setup) first. From the repository root, package the [sample project](../examples/sites/field-notes/open-bot.app.json) with GNU tar.

```sh
(cd examples/sites/field-notes && tar --format=ustar -cf build.tar open-bot.app.json public)
```

1. In **Config → Public access & webhooks → Hosting → Sites**, create a site. The display name and the project name can differ. The site gets a stable ID and an HTTPS URL.
2. Upload `build.tar`. Compare the file list, sizes and SHA-256 hashes with your intended output. Open **Private preview**. Only the owner can open it from the dashboard. A copied URL grants no access.
3. Select **Owner only** or **Public**, choose **Promote** and confirm the revision and audience. Open the live URL in a signed-out browser to check the result. Changing a public site to private cannot retract copies that people already saved.
4. Change the sample text, rebuild and upload again. The live URL still serves the previous revision until you promote the new one. To undo a promotion, select a retained previous version, verify the audience and choose **Roll back**.

A draft preview expires after 24 hours. Identical uploads during that time reuse the same revision and expiry. Previously promoted builds remain eligible for rollback while retained. A stale confirmation or failed upload leaves the active site unchanged. Deleting a site removes all its revisions.

### Upload from a CLI or CI job

Create an upload token under **Upload token and deletion**. Store it in a secret store or a private file outside the project. Supply the token on standard input. Use your own dashboard URL, site ID and private file path.

```sh
bun scripts/ob-site.ts upload https://control.example.test "$SITE_ID" examples/sites/field-notes/build.tar < "$TOKEN_FILE"
```

This calls `POST /api/hosting/sites/{id}/upload` with a raw `application/x-tar` body. The CLI refuses redirects. The token authorizes uploads to that site only. It cannot list sites, read previews, publish, change access or delete. A rotation immediately replaces the old token. Control checks authorization again before committing an upload. The dashboard uses the same upload endpoint with its own session and manages sites at `/api/hosting/sites`.

## Project format and limits

Put a version 1 `open-bot.app.json` at the archive root, next to your built assets directory. Build outside Open Bot. Control runs no install scripts, server code or build commands.

```json
{
  "version": 1,
  "name": "field-notes",
  "assets": "./public",
  "spaFallback": true
}
```

Use a lowercase project slug of up to 63 characters with letters, digits and hyphens. Start with a letter or digit. The assets directory must contain `index.html`. The optional boolean `spaFallback` defaults to false. Set it to true to serve the root document for extensionless HTML navigations such as `/notes/42`. Explicit files and directory indexes take priority. Missing scripts, image requests, upgrades and reserved paths such as `/api`, `/desktop`, `/ws` and `/_ob` stay closed.

- Use an uncompressed POSIX ustar archive up to 10 MiB and 512 entries. The manifest is limited to 4 KiB. Each build allows 256 files, 2 MiB per file and 8 MiB of published data.
- Paths are case-sensitive ASCII, up to 255 characters and 16 segments. Use letters, digits, hyphens, underscores and interior dots. The [validator](../apps/control/src/sites/archive.ts) lists allowed file extensions. It refuses links, special files, case collisions, dotfiles, source maps, server files and common credential patterns. **Inspect every asset before publishing.** Pattern matching can miss embedded secrets and can reject harmless text.
- Use same-origin resources. The pilot blocks external script and API origins, framing, service workers and other web workers. Hosted sites receive no Open Bot API privileges. A site can run its own JavaScript in the visitor's browser.
- An owner can have eight sites. Each site retains up to five builds and protects its three most recent promotions from draft churn. The instance allows 128 sites, 16,384 stored files and 256 MiB of asset data. Reserve extra disk space for SQLite metadata, journals and backups.
- Control allows one concurrent upload per site, two per instance, 12 upload attempts per site per minute and 240 dashboard management requests per owner per minute. The panel shows process-local traffic counts, body bytes and recent failure messages. Restarting control clears these counters.

## Operator setup

Use one control process and a trusted TLS terminator in the same network namespace. Reserve a separate registrable domain for hosting, including previews. Keep the dashboard, login, plugin pages and unrelated services off this domain. Only enable the pilot for trusted accounts. Every active dashboard user can create sites when it is enabled.

Ship control, web and DB together with migration 0050. The normal setup wizard and Compose wiring follow in Stage 11. For a manually managed pilot, configure the control process directly. These are example values.

```dotenv
OPEN_BOT_PUBLIC_URL=https://control.example.test
COOKIE_SECURE=1
OPEN_BOT_TRUST_PROXY=1
OPEN_BOT_HOSTING=1
OPEN_BOT_HOSTING_PORT=8143
OPEN_BOT_HOSTING_DOMAIN=hosted.test
OPEN_BOT_HOSTING_CERT_FILE=/etc/open-bot/hosting-leaf.pem
```

1. Point wildcard DNS at the proxy. Install the matching wildcard certificate and private key on the proxy. Give control read access to the public PEM leaf only. It checks the wildcard SAN and validity interval. The TLS status in the panel reflects that file. Verify external DNS, SNI, chain, renewal and reachability at the edge. Restart control after replacing the PEM.
2. Route dashboard management to the normal control listener. Route `s-<site UUID>.hosted.test` and `p-<build UUID>.hosted.test` exclusively to the separate listener on `127.0.0.1:8143`. Both paths require an IPv4 loopback peer. Restrict access to trusted processes. Reject ambiguous authorities, mismatched SNI, non-HTTPS requests and unknown hosts at the edge.
3. Preserve the exact validated Host, Origin, cookies and request path. Strip client forwarding headers, set `X-Forwarded-Proto: https` and set `X-Original-URI` to the raw path including any query string. For sites also set `X-Site-SNI` from the verified TLS server name. Preserve authorization for CLI uploads to the dashboard. Never log codes, tokens, cookies or request bodies. Bound request rates and bandwidth at the edge. Disable proxy caching and HTML rewriting.
4. Check the sample as owner and as a signed-out visitor. Public GET and HEAD responses use per-site, per-revision ETags and require revalidation, including fingerprinted files. Private responses use `private, no-store`. An owner opens a private origin with a single-use form code valid for 60 seconds. The host-only Secure, HttpOnly cookie lasts up to 30 minutes and depends on the original login and current generation. A restart clears codes and private sessions. Open the site again from the dashboard.

To disable hosting, close the edge routes, unset `OPEN_BOT_HOSTING` and restart control. Keep migration 0050 and its triggers on downgrade. The saved public selection survives a normal restart, so review DNS, certificates and access before reopening ingress. Full backups verify file integrity. A restored database starts with sites paused, previews expired and deployment tokens cleared. After checking the origin, promote a retained release again or upload a new build and issue fresh tokens.

Custom domains, automated certificates, additional viewers, dynamic handlers and live sockets are later [implementation stages](open-bot-workers-plan.md#11--domains-https-and-visitor-access).

## Verification

Run from the repository root with Bun, OpenSSL, GNU tar and curl. The tests use temporary certificates and loopback sockets. They require no Docker image or external DNS.

```sh
bun --no-env-file test --timeout 60000 apps/control/src/sites packages/db/src/sites.test.ts apps/web/src/sites-panel.render.test.tsx
bun run typecheck
```

The [listener test](../apps/control/src/sites/hosting.test.ts) uploads via the CLI over TLS, deletes the checkout, closes both listeners and the database, then opens the database in a fresh process with only the site listener. It verifies the public response with curl and a local trust anchor. Other tests cover session revocation, promotion races, archived assets, backup recovery, private previews, SPA navigation and rollback.
