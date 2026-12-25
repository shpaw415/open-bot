# Sign in on the conversation desktop

Facebook, Amazon US, Amazon Canada and Google Account use the normal Chrome profile for the conversation. These routes are on by default. No site list, password or sign-in URL is needed from the agent.

## What the owner does

1. Check the conversation, service and address on the sign-in card. Select **Open in Chrome** for that service. Use this option only on a trusted desktop.
2. Sign in on the provider's page. Check the address bar before entering details. Follow the site's own account selection, password, passkey, approval and verification instructions. The provider displays any errors directly. Open-Bot never submits or retries a password here.
3. Check the account on the provider's home page. Choose **I'm signed in. Return control**. The agent continues in the same Chrome profile. The account stays available until sign-out or provider session expiry.

**Cancel request** closes the tab opened by this request. It does not sign out of the service, revoke a session or erase activity. Minimizing the viewer keeps the request open. Resume from the same dashboard session within 15 minutes. To end access, sign out on the website in desktop Chrome. A website may also let you end other sessions in its account settings.

## Agent command

Use `ob-chrome --session SESSION login SERVICE` once. On a waiting receipt, point to the sign-in card, end the turn and wait for the owner's answer. The agent never searches for a login button, chooses a provider, supplies an arbitrary redirect or operates the screen while it is held. A lost response can be checked with `login status OPERATION_ID`. A blocker ends the request.

| Service | Command argument | First destination | Return page |
| --- | --- | --- | --- |
| Facebook personal | `facebook` | www.facebook.com/login/ | Facebook home |
| Amazon US | `amazon` or `amazon-us` | www.amazon.com/ap/signin | Amazon US home |
| Amazon Canada | `amazon-ca` | www.amazon.ca/ap/signin | Amazon Canada home |
| Google Account | `google` | accounts.google.com/ServiceLogin | myaccount.google.com, preserving the numerical account selection |

Each route uses a fixed HTTPS destination and return address. The US is the default store for an unspecified Amazon request. Google Account sign-in does not grant third-party OAuth access. Business Facebook and other regional stores have no built-in route.

The owner uses VNC from the first step on these services. There are no guided attempts to exhaust. [Other compatible sites](website-login-pilot.md) default to the protected browser, with up to two guided attempts before manual completion inside the private viewer. Explicitly setting `OPEN_BOT_PRIVATE_LOGIN=0` selects the legacy wizard for those other sites. The separate configured one-time report is unchanged.

## What access means

- The regular desktop is shared with its apps and agents. A screen hold pauses normal Open-Bot browser and recording tools. Desktop processes with access to the display, debugging port or profile may still observe it. Other Chrome profiles for this desktop account can inherit session data through the existing profile sync. Use a trusted desktop.
- There is no Open-Bot username or password field for these routes. The embedded viewer displays desktop pixels and sends input to the desktop. It disables clipboard assistance. Managed Chrome profiles turn off saving new passwords, automatic sign-in and address and card autofill. Previously saved site passwords and password managers can still offer site-specific suggestions.
- Control accepts a sign-in viewer only for the requesting account, thread, owner session and active question. Existing dashboard viewers lose access during sign-in. The normal recorder pauses and skips events cached during the hold. A running video recording or manual takeover must end before opening the tab.
- The owner confirms the account. Control checks the tracked tab, page address, focus and visible sign-in fields. It cannot independently prove account identity. It closes the sign-in tab and opens a clean service page in that profile. The continuation contains a fixed receipt. The agent verifies the account and task before acting. Normal approval rules still apply.
- Cancellation, logout and expiry close the owned tab without sending the continuation. Control records only the question, user, thread and service origin for cleanup after restart. It restores the viewer restriction before accepting connections and retries interrupted cleanup.

## Verification and rollout

Ship control, web and rebuilt desktop together using `bun run images && bun run update`. Reload dashboards. No schema migration is needed. Use the matching desktop image, HTTPS and WebSocket support on the dashboard. To roll back, end pending sign-ins before reverting the three components. Existing signed-in desktop profiles are retained.

Run the [private viewer checks](website-login-pilot.md#verification) and the following checks in separate processes. The browser tests use local fixtures. The noVNC check needs Playwright Core, the computer image, a Chrome executable and X11 tools.

```sh
TEST_DESKTOP_LOGIN=1 xvfb-run -a bun --no-env-file test apps/control/src/nav/desktop-login.test.ts
bun --no-env-file test images/opencode/desktop-login.test.ts images/opencode/sync-chromium.test.ts
bun --no-env-file test apps/control/src/nav/devtools.test.ts apps/control/src/nav/chrome.test.ts
bun --no-env-file test apps/web/src/mobile-vnc
node apps/web/scripts/verify-desktop-login.cjs
```

Before claiming live compatibility, exercise an authorized test account on each service and store. Check redirects, an already-signed-in profile, a rejected login, device verification, Google account switching, cancellation, reconnection and the resumed task. Check physical phone keyboards and password-manager behavior separately. Provider pages, account policies and verification requirements can change.
