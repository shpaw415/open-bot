# Chrome sign-in and the website vault

See the [discovery plan](website-login-discovery-plan.md) and [review record](website-login-discovery-reviews.md) for design decisions and the separate live provider release gate.

## Default sign-in

[Built-in website connections](desktop-platform-login.md) use one Open-Bot connection modal. Before **Connect to [site]**, explain that the conversation's regular Chrome profile is shared with desktop agents and apps. They can see the screen and may use the account while it stays signed in. The owner submits each step in the site's own fields. The dashboard has no local credential fields for autofill. Open-Bot never saves a password to the vault or retries a submission for these services.

Outlook personal and work accounts have distinct destinations. The owner chooses email entry on supported Microsoft account pickers and explicitly answers any stay-signed-in prompt. Device approval numbers appear only in the owner’s connection window.

[AI website connections](desktop-platform-login.md#ai-websites) keep chat sites and developer consoles separate. The owner can confirm an existing session or use a supported passwordless method. Only the owner requests and submits a code or approves a phone or email prompt. Never send sign-in links or codes through chat. A required password or unsupported step stops the AI guide without spending a try. Website sign-in grants no third-party access and makes no changes to provider keys, models or subscriptions.

After the site checks pass, **Use this account** confirms the owner's choice and resumes the task automatically in the same Chrome profile. Closing or minimizing the modal pauses the view. **Resume sign-in** reopens it from the card. **Cancel** ends the request without signing out.

On the first confirmed refusal the modal explains the problem and focuses the field for correction when the same form is still available. The owner must edit and submit it. If the site requires a fresh form, choose **Try again**. A brief interruption triggers a status check and an attempt to reconnect to the same step without replaying input. Only a second distinct, confirmed refusal in this request unlocks **Continue on [site]**. The full desktop viewer opens in the same modal. **Review account** pauses the viewer and shows a preview of the tracked site. The owner can choose **Back to site** to change accounts. Only **Use this account** resumes the task after a fresh check of the reviewed document. Empty fields, interruptions, redirects, unclear results, unsupported steps, lockouts and recovery never count.

[Other supported sites](website-login-pilot.md) use a separate, disposable Chrome by default. Their guided attempts, manual completion inside the private viewer and optional vault saving are independent of desktop sign-in. The configured one-time report is unchanged.

## Legacy wizard for other sites with `OPEN_BOT_PRIVATE_LOGIN=0`

The agent uses an existing authorized session when available. A new website login defaults to `ob-chrome --session SESSION login https://accounts.example.org/login`. The agent finds the login page on the intended site and includes its path. Use a public HTTPS origin on port 443 and a plain path without a query, credentials, tokens or fragment. An origin alone opens `/`. Control keeps the path with the live request. Saved credentials remain scoped to the exact origin. No site catalog is required. Private Chrome starts before any question or alert. Control binds discovery to the current user turn, limits it to 60 seconds and three entry clicks, and checks the actual form again before handing the same browser to the owner. The agent ends the turn only on `waiting=true`.

For explicit navigation use `login discover HTTPS_LOGIN_URL`, then `login select DISCOVERY REVISION HANDLE` on `choice_required`. On `form_ready` use `login request DISCOVERY REVISION --identifier HANDLE --submit HANDLE` and include `--password HANDLE` for a combined form. Supply only the returned handles. Recover a lost response with `login status OPERATION_ID`. A blocker creates no question. Never use a shared desktop for credentials.

1. **Check the site and task.** Check the service address and the destination for your credentials in the conversation or Request Center. For a saved login, choose **Sign in with saved account** or **Use another account**. Saving is optional.
2. **Complete sign-in.** Enter only the current fields. On a split form, continue with your identifier first. You can change it from the password step. A saved account authorizes one attempt across matching steps. Enter a code only if prompted, or approve on your device. The wizard checks progress automatically. On rejection, Chrome starts fresh and looks for the first step again. Correct your details and try again. A rejected code can be corrected on the same live challenge. The wizard never resubmits a password or code on its own.
3. **Check the account and grant access.** Chrome opens a fresh same-origin view, using the WordPress profile when the login path identifies the installation. If the account is unclear, use the enlarged private view to open the profile. Zoom, scroll or use the arrow keys and Enter to click. Cancel if unsure. Saving or replacing an encrypted login is a separate, unchecked choice. Confirm the account to let the agent read and change it for the requested task.

The wizard shows **Signed in** when a fresh view confirms an account. If the site returns an error, the owner sees the detected message as plain text, limited to 320 characters with echoed credentials masked. The message stays in the private request and out of conversation history. Chrome keeps checking the submitted page for up to 12 seconds when a result is unclear, so a delayed error or verification prompt can appear before a profile check. If the site silently returns the sign-in form, Chrome checks the page again before offering a retry. An unclear account still needs a private profile check.

The original conversation resumes and uses `ob-chrome --session SESSION vault REQUEST read`, `click X Y`, `type X Y TEXT`, `scroll DY`, `navigate /path` or `close`. The agent receives visible text and control coordinates. Its normal desktop Chrome stays separate.

The entire request, including agent access, expires after 15 minutes. Use **Stop access** beside the conversation to close the session. The owner can also close a shared session or delete a saved login in **Settings → API Keys → Comptes de sites web**. Deletion also interrupts pending use. Closing a browser cannot undo actions already received by the site. Signing out of the approving dashboard session revokes access.

Control runs a disposable headless Chrome in the desktop image with its own temporary profile, debugging pipe and display, no desktop mounts and no published ports. The proxy connects to public IPv4 addresses on port 443. The active tab enforces the exact document origin. The proxy restricts connections to the active host. Sites that depend on third-party resources may fail to load. The site’s own scripts can read values entered into its fields. The agent has no debugging, cookie, raw network, screenshot or arbitrary script interface into this browser. As with other desktop commands, the bearer identifies the owner, and the request ID and thread select the approved session. Processes sharing that owner's desktop are part of the same trust boundary.

The protected vault keeps one encrypted login per owner and exact origin. API and Git slots have a separate namespace. Sessions and pending authorizations are in memory. A restart requires a new request. The dashboard must be secure and same-origin (HTTPS, or loopback for local use). Configure the canonical public origin behind a reverse proxy. Cross-origin SSO, passkeys, multi-field OTPs, unusual forms, downloads and sites that block headless Chrome may be unavailable. Stop if the form cannot be verified. Never request passwords or codes in chat.

Control accepts recognized same-origin POST login forms. A recognized Next button inside such a form can also switch slides without navigating. Page checks are heuristic. A visible account label and evidence of a signed-in session allow review. The owner verifies the identity. Chrome checks that the account evidence and address still match before granting access. An unrecognized form or account can prevent sharing. A lost response triggers a status check. Cancel or start over if the result remains unclear.

**Provider pilot.** Live cross-origin routes including Facebook Business remain disabled. The isolated two-host test exercises a reviewed redirect or opener-bound popup, callback state, a new service-only context and a restricted host cookie. It does not establish compatibility with a live provider. Verify actual destinations, account proof and service isolation using an authorized test account before enabling a specific route. Keep live routes off on rollback.

With Playwright and Chrome configured as below, run `TEST_WEBSITE_WIZARD=1 bun test apps/control/src/thread-questions.test.ts -t 'isolated provider'` for the offline CLI, control, dashboard and private Chrome integration. It requires Docker and the desktop image.

Ship control, web and the rebuilt desktop together with `bun run images && bun run update`. No database migration. Run `TEST_LOGIN_DOCKER=1 bun test apps/control/src/website-browser.test.ts` for a network-isolated TLS and MFA fixture. Run the thread-questions, secret-requests, screens, agent-questions dashboard, seed-agents, ob-ask and ob-chrome tests separately. Run `node scripts/verify-website-login.cjs` with Playwright on `NODE_PATH` and `CHROMIUM_EXECUTABLE_PATH` pointing to Chrome for the mobile and desktop wizard checks.

## One-time website reports

`ob-chrome --session SESSION sign-in https://factures.example.org` files a 15-minute request for an active conversation. End the turn. The owner can answer in the conversation or Request Center. The broker uses a fresh HTTP session outside the desktop, reads one configured report and discards the session. The verified report is stored in question history and sent to the original conversation. The browser on the desktop stays signed out. No saved credentials, general interactive browsing, downloads, passkeys, cross-origin SSO or JavaScript login flows in this implementation. Use screen handoff for unsupported sites.

**Operator setup:** disabled by default. Configure `OPEN_BOT_PUBLIC_URL` as the canonical HTTPS dashboard origin without a trailing slash and `OPEN_BOT_SIGN_IN_SITES` as a JSON array in the control environment. Example for a fictional service (adapt the markup contract before enabling; never put credentials in this configuration):

```json
[{"origin":"https://factures.example.org","login":"/login","username":"email","password":"pass","hidden":["nonce"],"rejected":"invalid-login","locked":"locked","otp":"/verify","code":"pin","invalidCode":"wrong-code","recovery":"/reset","view":"/summary","account":"account-email","report":"Date et montant de la dernière facture","fields":{"date":{"id":"invoice-date","type":"date"},"total":{"id":"invoice-total","type":"amount"}}}]
```

Only configure trusted providers. Verify that `view` is a side-effect-free, authenticated GET, `account` is the unique provider-rendered element ID containing the exact authenticated username, and `report` describes all of the fields shared. Report fields are unique HTML IDs of plain text values: amount (decimal), date (YYYY-MM-DD), count (integer) or status (paid/pending/unpaid/overdue/cancelled/shipped/delivered). Do not select user-generated content. The operator and provider are trusted to identify the correct data. Each origin has one report. Login GET must supply one explicit POST form to `login`, with named inputs and optional allowlisted hidden anti-CSRF fields. `otp`, `code`, `invalidCode` are optional as a group. Rejection, lock and invalid-code IDs must appear only for their respective outcomes. The broker supports root-path cookies and at most one 302/303 to the configured OTP or report path per submission. It fetches no subresources. Requires public IPv4, valid TLS and `/usr/bin/curl` in control. Keep request-body logging disabled at the proxy.

Only submit through the dedicated card. Confirmed rejection clears the form; ambiguous outcomes stop. Verification codes must come from the same dashboard session within five minutes of the challenge. Five manual submissions per owner/site per 15 minutes (in-process). Cancellation aborts outstanding work and cannot undo a submission the site has received. Logout or control restart interrupts verification; cancel the old card and request a fresh one. Roll out control + dashboard before refreshing the desktop image and seed CLI. No SQL migration.

### Provider-confirmed email or app approval

For a service that lets the owner approve a pending login from an email link or app and updates the **same** isolated session, add e.g. `"approval":{"channel":"email","pending":"awaiting-confirmation","status":"/approval/status"}` to its site entry. Use `"app"` for push approval. The `pending` element ID must appear only on the provider's pending HTML page. A code-only challenge still uses the private form. The agent and broker do not access mailboxes.

The status path must be a dedicated same-origin, side-effect-free, non-cacheable, session-bound GET. Return HTTP 200 JSON: `{"state":"pending"}`, `{"state":"denied"}` or `{"state":"approved","account":"<exact username>"}`. Control checks in the background every five seconds for at most five minutes, even if the dashboard closes. Only pending repeats. Approval requires a second identity match on the protected report. Refusal, unexpected responses, logout, cancellation, expiry or loss of authorization stop verification; no retry of credentials. Deploy control and dashboard together. This optional contract is not a generic integration for sites sending numeric email codes.

## Further proposals for verified report accounts

The proposals below concern provider-verified account recovery, pooling and status-only grants. Interactive Chrome currently relies on the owner to verify the account. One-time reports stay separate.

## When a sign-in fails

The isolated authentication broker classifies the result on the approved HTTPS origin. Only a confirmed rejection of the submitted username/password opens credential recovery. An agent's report, a generic error, or a login form still on screen is insufficient.

| Observation | Response |
| --- | --- |
| Username or password rejected | Stop on the first rejection. Mark that saved credential version **Needs attention** and open one correction request. For a first sign-in, reopen the original card and save nothing. |
| Verification code required, wrong or expired | Continue the private MFA step. Ask for a fresh code when appropriate; leave the password alone. |
| Account locked, rate limited or password reset required | Stop submissions. Show the site's wait time if known, or direct the owner to the site's recovery process. No automatic reset or retry. |
| Timeout, connection loss or unclear result | Check the session without resubmitting. If still uncertain, offer private user review. Do not mark the password invalid. |
| Unexpected origin or account | Block the handoff. Never send credentials to an unapproved destination or continue as a different account. |

## One request, available in two places

> **Sign-in needs attention** · `https://www.amazon.ca` · Personal
>
> The site didn't accept the username or password. Your invoice download is paused. Open-bot won't try these saved details again.
>
> **Correct sign-in** · **Forgot password?** · **Later** · **Cancel task**

The dashboard renders this card from broker state, never from agent-authored Markdown. **Correct sign-in** opens a private form with an editable username, blank password and two options: **Verify and update saved login** or **Use once for this task**. For first use, saving is opt-in. **Forgot password?** opens the provider's trusted recovery page on the user's device. The user returns to verify updated details; following a reset link alone does not resume work.

**Later** keeps the request in the Request Center until expiry. **Cancel task** removes only that task from the wait. Expired or cancelled tasks stay stopped; neither action re-enables rejected credentials. The owner can still repair a saved account under **Config → Website Accounts**.

## Verify before saving or resuming

1. Serialize sign-ins for each owner and website account. Persist the rejected-version block across restarts. Other authorized threads and scheduled jobs needing that login join the existing request without submitting again or sending duplicate alerts. Unrelated work continues. The desktop's ordinary retry-on-rejection guidance does not apply to broker-managed logins.
2. Accept corrections only from the signed-in owner through a dedicated broker form. Bind each submission to the request, approved origin, account and current revision. Consume it once, enforce account-level attempt limits and honor provider cooldowns. Keep secrets out of ordinary question answers, transcripts, CLI arguments, notifications, logs, recordings and agent-accessible browser state.
3. Verify the new sign-in in a fresh isolated session, including any MFA and confirmation of the intended account. A pre-existing session cannot validate a replacement password. On another rejection, discard the candidate, clear the password field and update the same card. Never cycle through saved accounts.
4. On verified success with save consent, replace the rejected version atomically only if it is still current. Preserve the account's access policy. A one-time success authorizes only the selected task; other tasks remain waiting and the saved login stays flagged. A stale form cannot overwrite a newer correction or restore revoked access.
5. Recheck each waiting task's authorization, original turn, deadline and session before resuming. Deliver a status-only continuation once per eligible task. Reconcile lost acknowledgments rather than replaying actions. Continue from the last confirmed step; do not rerun completed work or replay missed scheduled runs.

**Acceptance example:** Two threads need the same saved account and a scheduled job fires while the owner is offline. One rejected submission produces one alert. The owner corrects a typo, completes MFA and saves. A cancelled thread stays stopped, the other continues its download, and the next scheduled run uses the verified login. No credential or verification code appears in task history.
