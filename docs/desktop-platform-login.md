# Sign in on the conversation desktop

Facebook, Amazon US, Amazon Canada and Google Account use the normal Chrome profile for the conversation. These routes are on by default. No site list, password or sign-in URL is needed from the agent.

## What the owner does

1. **Check the conversation, service and address.** Choose **Start guided sign-in** only if you trust this desktop. Chrome uses the regular conversation profile. Agents and desktop apps may see the screen and use an account that stays signed in, even if you cancel the request.
2. **Follow the card one step at a time.** The card shows just the site's current sign-in fields. Enter your details there and choose when to submit each step. Complete supported verification prompts as they appear. Never send passwords or codes in chat. Open-Bot never retries for you.
3. **Return control when ready.** When Chrome reaches the expected service page and the checks pass, review the account shown in the card. Select **Confirm account and return control** only if it is the right account. Cancel if unsure. A successful guided sign-in skips the full desktop viewer. The agent continues in the same Chrome profile. The account stays available until sign-out or provider session expiry.

**Cancel request** closes the tab opened by this request. It does not sign you out, revoke a session or erase activity. Resume a pending request in the same dashboard session within 15 minutes. To end access, sign out on the website in desktop Chrome. A website may also let you end other sessions in its account settings.

## If a step fails

| What happened | What to do |
| --- | --- |
| A required field is empty | Complete the field. You still have the same number of tries. |
| The provider explicitly rejected the first submission | Read the explanation. Choose **Check my details** if you want to correct them. You have one guided try left. |
| The provider rejected a second, separate submission | Choose **Finish on desktop** to open the full desktop viewer (VNC). Check the address bar, complete sign-in and verify the account before selecting **I’m signed in. Return control**. There is no third guided try. |
| The result is unclear or the connection was interrupted | Follow the status message in the card. If sign-in was interrupted, cancel the request. Never assume a password was rejected or send it again to test the connection. |
| The site locks the account, requests recovery or shows an unsupported step or unexpected destination | Stop and follow the site's recovery guidance as appropriate. Cancel the request if you cannot continue safely. |

Only two distinct, confirmed rejections in this request unlock desktop VNC. Moving from email to password, a redirect, a repeated error, a page that stays open and a lost reply never count as new refusals. A lockout, recovery requirement or unsupported step cannot unlock the viewer either.

## Agent command

Use `ob-chrome --session SESSION login SERVICE` once. On a waiting receipt, point to the sign-in card, end the turn and wait for the owner's answer. The agent never searches for a login button, chooses a provider, supplies an arbitrary redirect or operates the screen while it is held. A lost response can be checked with `login status OPERATION_ID`. A blocker ends the request.

| Service | Command argument | First destination | Return page |
| --- | --- | --- | --- |
| Facebook personal | `facebook` | www.facebook.com/login/ | Facebook home |
| Amazon US | `amazon` or `amazon-us` | www.amazon.com/ap/signin | Amazon US home |
| Amazon Canada | `amazon-ca` | www.amazon.ca/ap/signin | Amazon Canada home |
| Google Account | `google` | accounts.google.com/ServiceLogin | myaccount.google.com, preserving the numerical account selection |

Each route uses a fixed HTTPS destination and return address. The US is the default store for an unspecified Amazon request. Google Account sign-in does not grant third-party OAuth access. Business Facebook and other regional stores have no built-in route.

[Other compatible sites](website-login-pilot.md) default to the protected browser, with up to two guided attempts before manual completion inside the private viewer. Explicitly setting `OPEN_BOT_PRIVATE_LOGIN=0` selects the legacy wizard for those other sites. The separate configured one-time report is unchanged.

## What access means

- The regular desktop is shared with its apps and agents. A screen hold pauses normal Open-Bot browser and recording tools. Desktop processes with access to the display, debugging port or profile may still observe it. Other Chrome profiles for this desktop account can inherit session data through the existing profile sync. Use a trusted desktop.
- The guided card displays a restricted view of the provider's real controls in Chrome. It has no local username, password or verification code form. The viewer relays input to the site. Never log viewer traffic or record the screen. The sign-in request carries no field values, and no vault login or session transfer is involved.
- Full desktop viewing is reserved for the fallback. It disables clipboard assistance. Managed Chrome profiles turn off saving new passwords, automatic sign-in and address and card autofill. Previously saved site passwords and password managers can still offer site-specific suggestions.
- Control accepts a sign-in viewer only for the requesting account, thread, owner session and active question. Existing dashboard viewers lose access during sign-in. The normal recorder pauses and skips events cached during the hold. A running video recording or manual takeover must end before opening the tab.
- The owner confirms the account. Control checks the tracked tab, page address, focus and visible sign-in fields. It cannot independently prove account identity. It closes the sign-in tab and opens a clean service page in that profile. The continuation contains a fixed receipt. The agent verifies the account and task before acting. Normal approval rules still apply.
- Cancellation, logout and expiry close the owned tab without sending the continuation. Control records only the question, user, thread and service origin for cleanup after restart. It restores the viewer restriction before accepting connections and retries interrupted cleanup.

## Verification and rollout

Ship control, web and rebuilt desktop together using `bun run images && bun run update`. Reload dashboards. No schema migration is needed. Use the matching desktop image, HTTPS and WebSocket support on the dashboard. To roll back, end pending sign-ins before reverting the three components. Existing signed-in desktop profiles are retained.

Run the [private viewer checks](website-login-pilot.md#verification) and the following checks in separate processes. The browser tests use local fixtures. Verify that a guided success never connects to desktop VNC, a first rejection permits one owner correction and only a second rejection permits a desktop connection. Check that refreshing or reconnecting never repeats a submission or counts a rejection twice. The noVNC check needs Playwright Core, the computer image, a Chrome executable and X11 tools.

```sh
TEST_DESKTOP_LOGIN=1 xvfb-run -a bun --no-env-file test apps/control/src/nav/desktop-login.test.ts
TEST_DESKTOP_LOGIN=1 xvfb-run -a bun --no-env-file test apps/control/src/nav/desktop-guided.test.ts
bun --no-env-file test images/opencode/desktop-login.test.ts images/opencode/sync-chromium.test.ts
bun --no-env-file test apps/control/src/nav/devtools.test.ts apps/control/src/nav/chrome.test.ts
bun --no-env-file test apps/web/src/mobile-vnc
node apps/web/scripts/verify-desktop-login.cjs
```

Before claiming live compatibility, exercise an authorized test account on each service and store. Check redirects, an already-signed-in profile, incomplete steps, a confirmed rejection, device verification, Google account switching, cancellation, reconnection and the resumed task. Exercise repeated refusals, locks and recovery with fixtures to avoid locking a live account. Check physical phone keyboards and password-manager behavior separately. Provider pages, account policies and verification requirements can change.
