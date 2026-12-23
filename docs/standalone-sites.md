# Standalone websites

Standalone hosting is an opt-in pilot for one trusted instance. Open Bot control serves ordinary HTML, CSS, JavaScript and other prebuilt files from its SQLite database. You can remove the project checkout, shut down the desktop and leave Supabase stopped. The control process, TLS proxy and DNS still need to be available. Public visitors need no account for static files. The [dynamic site pilot](#dynamic-site-pilot) uses an isolated listener.

See [hosting operations](#hosting-operations-and-release-checks) for the local release verifier, limits, metrics and recovery steps.

The [Open Bot deployment plan for OVHcloud](ovhcloud-scaling-plan.md) covers desktops, OpenViking, shared storage, sandboxes and the [Workers API](ovhcloud-scaling-plan.md#4-scale-the-open-bot-workers-api-independently). A hosted app can serve visitors while its owner's desktop sleeps.

## Publish the example

Ask the operator to configure the [dedicated listener](#operator-setup) first. From the repository root, package the [sample project](../examples/sites/field-notes/open-bot.app.json) with GNU tar.

```sh
(cd examples/sites/field-notes && tar --format=ustar -cf build.tar open-bot.app.json public)
```

1. In **Config → Public access & webhooks → Hosting → Sites**, create a site. The display name and the project name can differ. The site gets a stable ID and an HTTPS URL.
2. Upload `build.tar`. Compare the file list, sizes and SHA-256 hashes with your intended output. Open **Private preview**. Only the owner can open it from the dashboard. A copied URL grants no access.
3. Select a private audience or **Public**, choose **Promote** and confirm the revision and audience. Open the live URL in a signed-out browser to check the result. Changing a public site to private cannot retract copies that people already saved.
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

## Custom domains

1. Under **Custom domains**, enter a hostname such as `notes.customer.test`. Use a DNS name that supports a regular CNAME. Internationalized names need their ASCII spelling. Control normalizes case and a final dot. It rejects wildcards, IP addresses, protected registrable domains and overlapping parent or child reservations.
2. Publish the displayed TXT value at `_open-bot.notes.customer.test` and point the CNAME at the exact platform hostname shown. Keep both records available to the control resolver. Each claim has a fresh challenge. A flattened record or a proxy that hides the CNAME will fail verification.
3. Have the operator configure the hostname on the TLS proxy and export the current public certificate as `notes.customer.test.pem` in the [certificate directory](#operator-setup). Use a regular file and replace it atomically after each renewal. Control reads a maximum of 32 KiB per custom certificate. It never fetches tenant URLs.
4. Select **Verify domain**. An active domain serves the same published revision and audience as the platform URL. Promotion remains a separate action. Each site permits four claims. Verification can be retried after five seconds.

| State | What to check |
|---|---|
| Pending | Publish the exact proof and CNAME within 24 hours. |
| Active | DNS and the leaf certificate passed. The site still needs a live revision. |
| Renewal failed | DNS passed. Check the exported certificate, hostname and validity dates. |
| Suspended | Check for lost proof, a changed CNAME, failed resolution or a stale check. After a restart, allow time for fresh verification. |

Control checks again at startup and every two minutes. A failed recheck closes the custom route. Checks older than ten minutes and expired certificates cannot authorize requests. A previously active binding has a 24-hour recovery window. Repeated failures do not extend a reservation. Detach a hostname before transferring it and remove the old proxy entry. The next owner needs a fresh TXT value. A detached or suspended domain loses its existing access sessions.

## Private viewers

Add up to 32 existing Open Bot accounts by email under **Private viewers**. The grant covers the live site, including future revisions and verified aliases. Previews remain owner-only. The owner can remove a viewer at any time. Public sites remain accessible to everyone while public. Review existing viewer grants before switching back to private.

No email is sent. A signed-in viewer can use **Hosting → Sites → Shared with me**. To leave desktops asleep, share the hostname and the dashboard's `/api/hosting/visit` link. The viewer enters the hostname, account email, password and, if enabled, an authenticator or recovery code. Passkey-only users can use a recovery code or open the site from an existing dashboard session. The visitor form creates no dashboard session and runs no desktop login hooks. It accepts five attempts per email and 60 total per minute.

The viewer confirms the destination and posts a one-time code to the exact site origin within 60 seconds. The host-only Secure, HttpOnly cookie lasts up to 30 minutes. Visiting `/_ob/logout` on that origin and confirming ends that session. Dashboard-based access also ends on dashboard logout. Direct visitor sessions are independent of a dashboard login and check the account and credential on each request. Revocation, a revision change or a control restart invalidates previous access. Private files always require authorization, including conditional reads, and use `private, no-store`.

## Operator setup

Use a single control process and a trusted local TLS proxy. Ship control, web, DB and the setup files together with migrations 0051–0053 on the Worker stack. Every active dashboard account can create sites when hosting is enabled. Start with trusted accounts. Reserve a registrable hosting domain separate from the dashboard, sign-in adapters and plugin pages. Keep unrelated services off the platform domain. The examples use local test names. Substitute domains you control.

### Linux Compose

1. Configure wildcard DNS and TLS at the proxy. Use your proxy's issuance and renewal facilities. The operator owns the private keys, chain validation, DNS, renewal and SNI handling. Copy only the current public wildcard PEM leaf to `deploy/hosting/certificates/platform.pem`. Place custom public leaves in the same directory by exact canonical hostname. Control re-reads certificates during verification. Keep the directory readable by control and writable only by the operator.
2. Create `deploy/hosting/sockets` as a private directory. For a proxy under a different user, assign this directory to a group dedicated to the proxy and use mode `2750` so new sockets inherit its group. Give the proxy traversal access to parent directories. An existing mode `0755` directory must be restricted first. The listeners create sockets with mode `0660`. Keep untrusted processes out of the directory. The proxy is trusted to supply the verified request metadata.
3. Run `bun run setup --custom`, choose an HTTPS dashboard origin and secure cookies, then enable **standalone website hosting** in advanced options. Enter the bare platform domain without a wildcard. Quick start defaults hosting to off. For an existing deployment the corresponding entries in `deploy/.env` are below. Keep the other settings intact and apply changes with `bun run update`.

```dotenv
OPEN_BOT_PUBLIC_URL=https://control.example.test
COOKIE_SECURE=1
OPEN_BOT_HOSTING=1
OPEN_BOT_HOSTING_DOMAIN=hosted.test
```

Compose mounts the certificates read-only and exposes two local Unix sockets. Configure these upstreams on the host. The ordinary dashboard listener keeps its existing configuration.

| Accepted HTTPS request | Upstream |
|---|---|
| Dashboard origin, `/api/hosting/*` including the sign-in page | `deploy/hosting/sockets/management.sock` |
| Platform sites `s-<site UUID>.hosted.test`, previews `p-<build UUID>.hosted.test` and configured custom hosts, all paths | `deploy/hosting/sockets/sites.sock` |
| All other dashboard paths | Existing dashboard upstream |

### Direct control process

For a local proxy outside Compose, leave `OPEN_BOT_HOSTING_SOCKET_DIR` unset. Add the following settings to the control environment. Send the management paths to the existing dashboard listener on IPv4 loopback and the site origins to `127.0.0.1:8143`. Both listeners require a trusted loopback peer for hosting. Keep other processes off these trusted interfaces.

```dotenv
OPEN_BOT_HOSTING_PORT=8143
OPEN_BOT_HOSTING_CERT_FILE=/etc/open-bot/certificates/platform.pem
OPEN_BOT_HOSTING_CERT_DIR=/etc/open-bot/certificates
```

### Proxy contract and verification

- Reject unknown, ambiguous and non-HTTPS authorities. Verify the TLS server name matches the request authority. Preserve the validated Host without the default port, Origin, cookies and raw request path. Strip untrusted forwarding metadata, set `X-Forwarded-Proto` to `https` and set `X-Original-URI` to the original path with any query string. For sites, set `X-Site-SNI` from the verified TLS server name. Preserve Authorization for CLI uploads on the dashboard.
- Disable caching and HTML rewriting at the proxy. Never log tokens, cookies, codes or request bodies. Preserve the service-worker and upgrade indicators or refuse those requests at the proxy. Site responses grant no cross-origin read access. Public responses revalidate using site and revision ETags.
- Apply connection and traffic limits at the edge. Control limits a site and its aliases together to 1,200 requests and 128 MiB of metered traffic per minute. The last 50 domain, viewer, token and promotion events per site survive restarts. These records exclude credentials and visitor identities.
- Test the sample both signed in and signed out. Verify an unrecognized host fails, a private page stays private after logout and a custom site closes after loss of its proof. The panel reflects the exported certificate and DNS checks. Check the externally served TLS chain and reachability separately.

To disable hosting, close the proxy routes, unset `OPEN_BOT_HOSTING` and restart control. Keep the migrations and their triggers on downgrade. The saved public selection survives a normal restart, so review DNS, certificates and access before reopening ingress. Full backups verify file integrity. Restored sites are paused, previews expire and deployment tokens, custom claims and viewer grants are cleared. Recheck the origin, promote a retained build or upload a new one, then reauthorize each domain and viewer.

## Dynamic site pilot

Stage 12 runs on a separate test listener with one trusted operator, one local database writer and a pinned Linux amd64 Supabase image. The normal hosting service accepts static uploads only. The [HTTP and live release gates](open-bot-workers-plan.md#pilot-release-checklist) remain open. Keep public ingress closed for this pilot.

### Run the field notes example

The [project](../examples/sites/field-notes-live/open-bot.app.json) combines a static landing page, two JSON routes, SQLite notes and a member room. From the repository root with Docker and the workspace dependencies installed, run the following commands.

```sh
export TEST_WORKER_IMAGE="$(bun run images --worker)"
TEST_WORKER_DOCKER=1 bun --no-env-file test --timeout 60000 apps/control/src/sites
```

The [end-to-end test](../apps/control/src/sites/hosting.test.ts) creates a disposable database and local listeners, packages the example as a ustar archive, verifies the digest, approves the build and seeds two observations. It checks anonymous reads, member search, a live connection through idle container eviction and a counter update after a cold start. With approval withdrawn, the socket closes, the API returns 503 and the landing page still works. Desktop, page and plugin lifecycle calls fail the test.

### Stage and approve a build

1. In an isolated harness, hold exclusive use of a dedicated Docker instance ID, separate from plugin deployments. Create `const pilot = await sitePilot(db, instance, image)` and pass `runtime: pilot.runtime` to `startSites` alongside the [site listener configuration](#operator-setup). Startup reaps stale containers with that instance label. Never share the label with another live process. Keep the database and listeners local.
2. Upload the archive as in the static walkthrough. The example archive contains exactly `open-bot.app.json`, `public` and `src`. Review the original source, check its SHA-256 against the panel, and review the complete build digest, assets, routes and binding disclosures. The owner preview serves static assets only. An API-only build has no preview.
3. The operator calls `pilot.approve([{owner, site, build, digest, public: false}])` with the reviewed account ID, site ID, build ID, digest and chosen audience. Supply the complete list once per pilot lifetime. Each site gets one approved revision. Dedicated placement is the default. Supply the same explicit `group` only for trusted sites under the same owner. Group members share a process and failure domain. Plugin placements are separate. The [pilot](../apps/control/src/sites/pilot.ts) reloads the verified code from the database. Uploads and dashboard sessions cannot set approvals.
4. Promote from the dashboard with the approved audience. Public routes on a private site still require a site session. Members use **Open as a member**, **Shared with me** or the [visitor form](#private-viewers) for restricted operations on a public site. Log in separately for each alias.
5. On shutdown, close the sites service and await `pilot.runtime.shutdown()` before releasing the instance ID. To replace approvals, retire that pilot and start a fresh one. Approvals live only in memory. Reopening the site database with static hosting alone leaves the deployed assets available. Protected APIs and rooms still require fresh authorization. Roll back to a retained static build before downgrading.

### Handler and data limits

- Declare one offline JS or TS entry outside the asset root. Use a single default function as in [worker.ts](../examples/sites/field-notes-live/src/worker.ts). Staging checks strict types and compilation without running the module. The compiler has a ten-second timeout and no separate OS memory quota. Use trusted sources only. The UTF-8 source counts toward storage and is limited to 64 KiB. Backups include source and site state. Never put credentials in the archive.
- Declare one to eight exact GET or POST routes under `/api/`. Paths have one to four lowercase slug segments. No wildcards, query parameters or implicit HEAD. A POST requires same-origin JSON with an object body up to 8 KiB. The only inputs are `handler`, `body` and `data`, all strings. GET uses `"{}"`. Return an object or array within 16 KiB and 16 levels of nesting. The host controls response headers and disables caching. Missing routes and upgrades never reach the SPA or desktop.
- The optional `DB` binding supplies a read-only array of strings encoded as JSON, up to 1,024 UTF-8 bytes. Only trusted harness code can call `db.sites.seed(owner, site, notes)`. **Every declared HTTP handler gets the entire site's notes when DB is enabled, including public handlers.** Unbound handlers and live commands receive an empty data string. Workers receive no cookies, owner identity, SQL handle, environment secrets, mail, AI, plugin or desktop authority.
- Pair `ROOMS` with one member-only `/live` socket. Use the [room protocol](../packages/plugin-kit/src/worker-room.ts) with `openbot.rooms.v1` and the exact HTTPS site origin. Each site has one durable counter named `main` across revisions and aliases. The gateway handles resume, ping and fan-out. Only a fresh increment needs the Worker. The reserved handler `increment` receives a JSON body with `room`, `count` and `amount` and must return exactly the new count in `{count}`. The gateway validates the sum and commits it with the receipt. The latest 128 updates support replay and retry deduplication. A stale cursor yields a fresh projection.
- The gateway limits connections to 32 overall, 16 per site and eight per member on a site. Send resume within ten seconds and a frame at least every 45 seconds. The host rechecks the session, domain, generation and approval during delivery, before committing updates and on a one-second sweep. Logout, revocation, promotion and domain loss close affected connections. Keep one gateway process for local fan-out. Server-rendered HTML and general Durable Object APIs remain outside the pilot.

The [assigned HTTP exercise](node-supervision.md#assigned-site-http-handlers) uses a separate pilot runtime for a single HTTP-only revision. It requires independent approval for each remote transfer, including the complete notes snapshot. Keep the mixed live example on the local runtime.

## Hosting operations and release checks

Run the [site verifier](../scripts/verify-sites.ts) from the repository root with Bun, workspace dependencies, GNU tar, OpenSSL and curl installed. It creates temporary databases and certificates and binds local listeners. It does not read the instance environment file, pull images, deploy code or enable features.

```sh
bun --no-env-file scripts/verify-sites.ts
```

The default run checks static delivery, host and identity isolation, and deployment recovery without a runner image. Dynamic and live results say `not run`. The full run also needs Docker and the reviewed local Linux amd64 adapter image. Use the image ID printed by the [Worker build](../images/worker/README.md). The verifier checks the local image ID and platform before starting the tests.

```sh
TEST_WORKER_IMAGE="$REVIEWED_IMAGE_ID" bun --no-env-file scripts/verify-sites.ts --with-workers
```

Use the last JSON line for the release record. A failed test, a missing required assertion, an unexpected skip or a missing timing sample fails verification. Check the [gate definitions](../scripts/site-gates.ts) when renaming or replacing release tests. The full run requires real Supabase dispatch, sharing and idle eviction. Passing the local checks leaves the [Stage 6 and 9 rollout decisions](open-bot-workers-plan.md#pilot-release-checklist) unchanged. Verify external DNS, certificate chains and proxy routing separately.

### Reading site metrics

Open **Hosting → Sites**, choose **Refresh sites** and expand **Hosting metrics**. Only the owner receives the site totals. The gateway combines aliases and previews under the site ID. Routine counters exclude paths, visitor identities, cookies, payloads and credentials.

| Metric | Interpretation |
|---|---|
| Storage | Retained file bytes, private Worker source and stored notes JSON. Reserve additional space for room rows, metadata, WAL files and backups. |
| Requests, bytes and denials | Resolved site requests, static and API response bodies plus outgoing room frames, and refused site requests. Unknown hosts have no site attribution. |
| Static responses and cache revalidations | Successful GET and HEAD responses including 304s. A 304 counts as a revalidated cache hit with no response body. A browser cache hit that never contacts the host is invisible. |
| Mean static processing time | Average time from listener entry through construction of those responses. The verifier measures first byte separately using curl over HTTP loopback, with one initial request and 30 subsequent SPA navigations. It reports the median and p95 in milliseconds. Neither measurement predicts public network latency. |
| Open WebSockets | Current connections in this gateway, including clients awaiting resume. |
| Worker calls, cold starts and queue time | Dispatch and launch attempts, including failed launches. Total queue time counts waits before dispatch or cancellation. The site triggering a shared process start pays for that start. |
| Worker quota refusals | Dispatches blocked by the site's compute budget. HTTP callers receive 503 and room clients receive a retry frame. Check this counter alongside runner availability. |

The gateway keeps up to 128 in-memory site records and the five latest failure summaries per site. Old records may expire under site churn. Restarting the listener resets its counters. Worker totals last for the isolated pilot lifetime. The database keeps the last 50 hosting audit events per site, up to five builds, and the most recent 128 room updates and receipts. Unpromoted previews expire after 24 hours.

### Limits and recovery

- Per minute, the gateway admits at most 1,200 requests per site and budgets 128 MiB across served assets, API request and response bodies, and outgoing room frames. Apply connection and bandwidth limits at the proxy too.
- The pilot allows 120 Worker dispatch attempts and six cold starts per approved site in a fixed 60-second window. Aliases, HTTP handlers and live commands share that budget. A warm invocation can still run after the cold-start limit. Authorization and quota checks precede runner eviction. Heartbeats and replay consume no Worker calls. The [control and account limits](../images/worker/README.md#isolation-and-resource-limits) also apply across site and plugin pools. A 503 or retry with no site quota refusal can mean shared capacity is exhausted. These process-local limits reset on restart. Keep external spending controls for any separately billed services.
- If promotion conflicts, refresh the site and compare the current revision and audience before trying again. A disconnected upload can be retried with the same archive. It cannot publish a revision.
- For a full disk, free space outside the live database, check storage and retry the failed operation. Failed writes preserve the prior build, room count and receipts. The verifier simulates exhaustion with a page cap on a disposable SQLite connection.
- If a retained Worker cannot read the current notes format or room history, promotion fails. Promote a compatible static maintenance build and preserve the original database for repair. Restore into a paused instance, verify the retained digest, reapprove bindings and audience, then obtain fresh domain proofs, viewer grants and site sessions. A retired revision requires a fresh upload and review.

## Additional checks

Run from the repository root with Bun, OpenSSL, GNU tar and curl. The tests use temporary certificates and loopback sockets. They require no Docker image or external DNS.

```sh
bun --no-env-file test --timeout 60000 apps/control/src/sites packages/db/src/sites.test.ts apps/web/src/sites-panel.render.test.tsx scripts/setup-config.test.ts scripts/dockerignore.test.ts
docker compose -f deploy/compose.yml config --quiet
bun run typecheck
```

The [listener test](../apps/control/src/sites/hosting.test.ts) uploads via the CLI over TLS, deletes the checkout, closes both listeners and the database, then opens the database in a fresh process with only the site listener. It verifies the public response with curl and a local trust anchor. Other tests cover session revocation, promotion races, archived assets, backup recovery, private previews, SPA navigation and rollback.
