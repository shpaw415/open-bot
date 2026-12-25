# Private Chrome sign-in pilot

This pilot covers interactive website login. Ordinary dashboard login, provider configuration and the one-time website report keep their existing behavior. The pilot is off by default. Use a test instance with the matching control, web and desktop image. The private viewer is specific to this request. It never connects to the desktop display.

## What the owner sees

1. Check the full website address and task in Chat or Requests. Select the saved account for this website or enter your details in private Chrome. You can choose **Finish signing in yourself** at any time before account review on a supported page.
2. A rejected login shows what the site actually reported and how many tries remain. **Check my details** opens a clean sign-in. An incomplete field costs no try. A saved account, email, password and verification steps together count as one guided try.
3. After two failed tries, **Finish signing in yourself** is the only sign-in option. It opens the site inside the card. A confirmed refusal starts fresh. An uncertain result keeps the current page for inspection. **Continue here** enables input on that page. A lock, recovery requirement, rate limit, denied approval or unexpected destination stops sign-in.
4. On the site, choose **I’m signed in** to check the account. If a field is still visible, finish the step and check again. Only **Allow access** lets the agent use the account for this task. **Wrong account** starts fresh without granting access. Manual sign-in never offers to save a password. Guided saving is optional and initially unchecked.
5. **Cancel** closes the browser. **Stop access** ends a grant. The original 15-minute deadline includes sign-in and agent access. A disconnected viewer can reconnect to the same browser with new authorization. A closed browser needs a new request.

The dashboard has no website password, username or code input in this mode. The owner sees a separate offline editor in the private Chrome profile or the verified site tab. The dashboard sends individual input events and explicit pastes to control over the protected viewer connection. Control and the private driver handle credentials. Only the website receives its sign-in submission. This is not protection against a compromised dashboard or a malicious site. Check the destination before typing. Keep request and socket payload logging off, including at reverse proxies.

## Service availability

| Service | Behavior with the pilot on |
| --- | --- |
| Facebook personal | A combined form, checkpoint and account contract runs on an isolated TLS fixture. Live release is held. |
| Amazon US and Canada | Separate sign-in, password, code and account contracts run on fixtures with distinct store and vault scopes. Live release is held. |
| Facebook Business | Blocked until the business session can be separated from personal authority. |
| Google Account | Recognized and unavailable. No Google credentials enter the viewer. |
| Sign in with Google | Requires a separately authorized external OAuth integration. It cannot grant a browser session. |
| Other sites | A verified, unambiguous same-origin HTTPS login may work. Private handback requires a single eligible Secure, HttpOnly, host-only `__Host-` service cookie and verified account evidence on a clean service page. Many sites do not meet these requirements. |

Use `ob-chrome --session SESSION login HTTPS_LOGIN_URL` once. Give the service origin for registered sites. For an unregistered site use its known sign-in path when available. Recover a lost reply with `login status OPERATION_ID`. A blocking receipt ends the attempt. The agent must never try alternate origins, choose providers, supply field mappings or ask for a password or code in chat or on the shared screen. The current catalog permits only one reviewed provider per service. Ambiguity stops before a question or vault lookup. A provider chooser and independently verified cross-origin authority are prerequisites for multi-provider routes.

## Boundaries and recovery

- The owner endpoint requires the authenticated dashboard session, exact origin, same-origin request headers, and `x-open-bot-website-viewer: 1`. An older tab cannot bind a pilot request or receive a legacy form description. Tab and document changes invalidate queued input. The server counts a try before the first website input command and never replays credentials after a lost response. The existing independent limits of five uses per action in fifteen minutes and twelve discovery launches per owner per minute still apply.
- A single-use 30-second ticket is the first WebSocket message. Each target has its own viewer. The protected transport carries a single RFB Tight JPEG rectangle per update with a separate, bounded control channel for input, semantic fields and display acknowledgements. The offline editor is 480 by 216 and the website tab is 960 by 720. A fresh epoch, displayed generation and final input sequence are required before submission. No desktop VNC connection, clipboard synchronization, file transfer or published port is available.
- Chrome runs with Docker networking disabled. A disposable sidecar accepts only a Unix socket connection for the exact approved HTTPS host. The proxy resolves and validates public IPv4 addresses and connects to a validated address. Chrome verifies site TLS. Both containers have lifetime limits. Only the socket volume reaches the browser, read-only. The active-tab checks and the network boundary restrict third-party resources and unsupported sign-in steps.
- Control observes an uncertain result for up to 12 seconds, a repeated code prompt for six seconds and a device challenge for five minutes. Only an explicit new rejection permits guided correction. A code has one correction on the same challenge. For an unblocked welcome page, one clean read can establish account proof. The broker isolates the approved service authority in a fresh context and verifies a unique identity, URL and document again before granting access. The thread must resume before an agent command is accepted.
- Closing a tab blanks pixels and drops its input queue. Cancellation, revocation, browser loss and safety stops close the browser and settle the question. The controller retains a safe reason for the original authenticated session for 30 seconds to resolve a race with the last status request. A restart cannot restore private browsing state.

## Installation and release

Ship control, web, CLI, Chrome driver and the rebuilt desktop seed together using `bun run images && bun run update`. No migration. Use a secure, canonical dashboard origin with WebSocket upgrades. Loopback HTTP is reserved for local tests. Set `OPEN_BOT_PRIVATE_LOGIN=1` only on an isolated pilot instance. The switch applies to all users of that instance. Reload open dashboards.

The reviewed release map in `apps/control/src/website-routes/releases.ts` is empty. Each future entry must pin the approved version, verification date and session cookie for both guided and manual review. The comma-separated `OPEN_BOT_PRIVATE_LOGIN_SITES` setting can only narrow that map. A disabled or changed registered service cannot fall through to generic discovery. Only authenticated administrators can read `GET /api/admin/website-login`. It returns in-memory counts by built-in version and a single generic bucket for guided grants, manual entries and grants, unknown results, route changes and cancellations. No identifiers, page contents or inputs are collected in those counters.

Recheck each candidate against an authorized live test account, including alternate languages, device approval, rejection, recovery, redirects and isolation. Check for drift before release and weekly while enabled. Withhold a changed route immediately. For rollback, stop pilot requests and grants, remove affected versions and restart the matched components. Turning off the pilot restores the previous interactive flow for new requests. Keep interactive sign-in out of use if that flow is unsuitable. Preserve saved vault records.

## Verification

Use the repository's Bun 1.5.0 runtime. Run each suite in its own process. Docker checks need the desktop image. Browser checks need Playwright on `NODE_PATH` and a Chrome binary in `CHROMIUM_EXECUTABLE_PATH`.

```sh
bun run typecheck
for file in apps/control/src/{agent-questions,website-private,website-viewer,secret-requests,screens}.test.ts apps/control/src/website-routes/routes.test.ts apps/web/src/agent-questions.render.test.tsx images/opencode/seed-agents.test.ts scripts/{ob-ask,ob-chrome,setup-config}.test.ts
do
  bun --no-env-file test "$file" || exit 1
done
TEST_LOGIN_DOCKER=1 bun --no-env-file test apps/control/src/website-browser.test.ts
TEST_LOGIN_DOCKER=1 bun --no-env-file test apps/control/src/website-network.test.ts
TEST_LOGIN_DOCKER=1 bun --no-env-file test apps/control/src/website-routes/catalog.docker.test.ts
TEST_WEBSITE_WIZARD=1 bun --no-env-file test apps/control/src/thread-questions.test.ts
node scripts/verify-website-login.cjs
docker compose -f deploy/compose.yml config --quiet
```

Set `TEST_WEBSITE_HEADED=1` to use a visible Chrome window for the dashboard tests. The isolated browser tests exercise English and French, 360px and 1120px widths, a reload after refusal, a missing field, a corrected second try, a saved split login, both manual handoffs, review, one resumption and revocation.

Before general rollout, check native password suggestions and save prompts with a disposable profile holding distinct dashboard and site credentials, and repeat with a password-manager extension. Test physical phones, touch input, paste, keyboard overlap, VoiceOver and TalkBack. Run the uncoached first-time user trial in both languages. Require at least nine of ten participants in each language to complete sign-in and identify who receives access. All participants must understand the failure and the next action. Block rollout for any leak, wrong destination, wrong account, unexplained failure or third guided attempt.

## Implementation review on 25 December 2026

Three independent reviewers rechecked the changes against the original [sign-in plan](https://github.com/shpaw415/open-bot/pull/633). These ratings cover the opt-in implementation and isolated tests. The live release checks above remain open.

| Review | First score | Rechecks | Corrections verified |
| --- | --- | --- | --- |
| Request lifecycle | 8/10 | 9.5/10 → 10/10 | Expire saved authorization before a late split continuation, keep one device deadline, check a welcome page without replay, and settle browser loss with an owner-only reason. |
| Isolation, viewer and driver | 7/10 | 10/10 | Isolate guided and manual account transfer, reject ambiguous identity, bind hidden challenges, close the browser on revocation and distinguish a changed page from a disconnected viewer. |
| Owner experience and service routing | 7/10 | 9/10 → 10/10 | Refuse old dashboard forms, focus the missing field, preserve the remaining try, support AltGr, keep Cancel visible and explain owner-initiated account changes correctly. |

The transport uses a small bundled decoder for the fixed RFB rectangle and a serialized driver pipe with correlated responses. It does not expose a general-purpose VNC server. Multi-provider selection, a permitted Google browser return, external OAuth and a managed IME bridge remain outside this single-origin pilot.
