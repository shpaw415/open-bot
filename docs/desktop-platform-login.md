# Connect a website in Open-Bot

For Facebook, Amazon US, Amazon Canada and Google Account, you can sign in and confirm your account in one window in Open-Bot. Your task resumes automatically.

## How to connect

1. **Check the request.** Review the conversation, site and address. Open-Bot uses your shared desktop. Agents and apps there may see the screen and use your account while it stays signed in, even if you cancel. If you trust this desktop, choose **Connect to [site]**, for example **Connect to Facebook**.
2. **Sign in.** Select a field and type your details. On a phone, tap a field to open the keyboard. Use **More options** to paste or zoom. Follow the prompts to sign in and complete any verification. Never send passwords or codes in chat.
3. **Check the account.** Choose **Use this account** if it's the right one. Open-Bot continues the task in the same signed-in Chrome profile. Cancel if you're unsure.

If you close or minimize the window, choose **Resume sign-in** on the request card to see the current step. Use the same dashboard session before the 15-minute request expires. **Cancel** ends the request without signing you out or undoing anything you submitted. The account stays available until you sign out of the site or its session expires.

## If a step fails

| What happened | What to do |
| --- | --- |
| A required field is empty | Complete the field. You still have the same number of tries. |
| The site rejected your first submission | Correct the field shown and submit it again. If the site needs a fresh form, choose **Try again** first. You have one try left. |
| The site rejected your second submission | Choose **Continue on [site]**. The full site opens in the same window. Check the address, finish signing in and verify the account before choosing **I’m signed in**. |
| The site is slow | Wait while Open-Bot checks for a response. If the check times out, choose **Check again**. This checks progress without sending your details again. |
| You switched tabs or briefly lost your connection | Return to the window. It checks your progress and tries to reconnect. If a change might be missing, check what you typed, correct it if needed and choose **I checked the field**. If the connection stays closed, choose **Reconnect**. |
| Sign-in is already open | Continue in the original window, or close it and choose **Reconnect** in this one. |
| The site locks the account, requests recovery or shows an unsupported step or unexpected destination | Stop and follow the site's recovery guidance as appropriate. Cancel the request if you cannot continue safely. |

Only two separate refusals confirmed by the site in this request unlock **Continue on [site]**. An empty field, a move from email to password, a redirect, a repeated error, a delay or a lost reply never counts as a new refusal. If the site locks your account, requires recovery or replaces a form during correction, Open-Bot stops. Cancel the request and follow the instructions in the window.

## Agent command

These services are enabled by default. Use `ob-chrome --session SESSION login SERVICE` once. On `waiting=true`, point to **Connect to [site]** in one sentence in the owner's language and end the turn. For example, “Choose **Connect to Facebook** to sign in here.” Wait for Open-Bot to resume the task. Never ask the owner to manage a browser, switch screens or send a follow-up message. Never search for a login button, choose a provider, supply an arbitrary redirect or operate the screen during sign-in. Check a lost response with `login status OPERATION_ID`. Explain blockers and stop.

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
- The connection modal shows only the relevant fields from the site's page in Chrome. The owner can tap the account preview to zoom in or out. The dashboard has no local username, password or verification code field for its own autofill to target. The viewer relays input to the site. Never log viewer traffic or record the screen. The sign-in request carries no field values, and no vault login or session transfer is involved.
- When hidden, the modal blanks the fields and closes the viewer. After a dropped connection, it automatically tries once to reconnect to the same step. It never displaces an active viewer or replays a key, paste, submission or account approval. When a submission is slow, the modal continues checking for up to 20 additional seconds before offering **Check again**.
- Only **Continue on [site]** opens the full desktop viewer (VNC) inside the modal. It disables clipboard assistance. Managed Chrome profiles turn off saving new passwords, automatic sign-in and address and card autofill. Previously saved site passwords and password managers can still offer site-specific suggestions.
- Control accepts a sign-in viewer only for the requesting account, thread, owner session and active question. Existing dashboard viewers lose access during sign-in. The normal recorder pauses and skips events cached during the hold. A running video recording or manual takeover must end before opening the tab.
- The owner confirms the account. Control checks the tracked tab, page address, focus and visible sign-in fields. It cannot independently prove account identity. It closes the sign-in tab and opens a clean service page in that profile. The continuation contains a fixed receipt. The agent verifies the account and task before acting. Normal approval rules still apply.
- Cancellation, logout and expiry close the owned tab without sending the continuation. Control records only the question, user, thread and service origin for cleanup after restart. It restores the viewer restriction before accepting connections and retries interrupted cleanup.

## Verification and rollout

Ship control, web and rebuilt desktop together using `bun run images && bun run update`. Reload dashboards. No schema migration is needed. Use the matching desktop image, HTTPS and WebSocket support on the dashboard. To roll back, end pending sign-ins before reverting the three components. Existing signed-in desktop profiles are retained.

Run the [private viewer checks](website-login-pilot.md#verification) and the following checks in separate processes. The browser tests use local fixtures. Check that the shared desktop disclosure precedes **Connect to [site]**, account review stays in the same modal, and confirmation resumes the task exactly once. A guided success must never connect to desktop VNC. A first rejection focuses the matching field on a verified form. Verify that an unchanged field, a stale alert or a code error on a password step never consumes a second attempt. Only a fresh, matching second rejection permits a desktop connection. Check that minimizing, refreshing or reconnecting never repeats a submission or counts a rejection twice. The noVNC check needs Playwright Core, the computer image, a Chrome executable and X11 tools.

```sh
TEST_DESKTOP_LOGIN=1 xvfb-run -a bun --no-env-file test apps/control/src/nav/desktop-login.test.ts
TEST_DESKTOP_LOGIN=1 xvfb-run -a bun --no-env-file test apps/control/src/nav/desktop-guided.test.ts
bun --no-env-file test images/opencode/desktop-login.test.ts images/opencode/sync-chromium.test.ts
bun --no-env-file test apps/control/src/nav/devtools.test.ts apps/control/src/nav/chrome.test.ts
bun --no-env-file test apps/web/src/website-viewer.test.tsx
bun --no-env-file test apps/web/src/mobile-vnc
node apps/web/scripts/verify-desktop-login.cjs
```

Before claiming live compatibility, exercise an authorized test account on each service and store. Check redirects, an already-signed-in profile, incomplete steps, a confirmed rejection, device verification, Google account switching, cancellation, reconnection and the resumed task. Exercise repeated refusals, locks and recovery with fixtures to avoid locking a live account. Check physical phone keyboards and password-manager behavior separately. Provider pages, account policies and verification requirements can change.
