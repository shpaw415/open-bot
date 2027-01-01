# Website access through VNC

Use the conversation’s existing Chrome window. An agent may use an authorized session or sign in with credentials it already knows when it has permission for the exact site and account and can enter them safely. An owner can also explicitly share one login through [Passwords](password-manager.md). The agent must never solicit secrets in chat or extract them from the browser. On a rejected attempt, unavailable credentials, MFA or any uncertainty, stop and hand over the screen.

## When you need to sign in

1. Open the conversation’s screen. Stop Teach and Live Assist. Choose **Take control** and wait for the handover before typing. Check the address and account in Chrome.
2. Sign in on the website and complete any verification there. If the website offers a QR code, scan it directly from the VNC screen. Keep passwords, codes and screenshots out of chat.
3. Choose **Return control** in the conversation when ready. In the touch viewer, tap **Release** and choose **Done and tell agent** if offered. The agent waits until you return control and checks a non-sensitive account indicator before continuing.

The desktop is shared. Other applications may see the screen and use the signed-in session. Return control only if you trust the desktop with that account. Sign out on the site when access should end. [Chrome profiles](vnc-google-profiles.md) can help keep browser data separate.

## Agent behavior

During hands-free plugin key retrieval, a new login or verification challenge ends retrieval. Never hand over VNC for this step. Check the exact live approval, cancel it once with `ob-secret cancel REQUEST_ID`, confirm cancellation and offer private entry. An uncertain result requires checking what was issued or saved. Only after the owner opts in and the target is still empty, open a new `plugin.store` card without `--key-site`. A successful save still needs a read-only plugin check.

The dashboard suppresses screen instructions in direct replies to a browser key approval, including older replies. The parent message ID links the two across pagination and streaming. The link affects presentation only. Existing holds, ordinary sign-in handoffs and the original ten-minute deadline stay independent.

Only the original foreground conversation hands over VNC for website sign-in. Open the official site in that thread, explain that the desktop is shared and end the turn with `![screen](open-bot://screen)`. Workers and council members report the site and blocker to the coordinator. Scheduled jobs leave a note. Reserve `ob-ask attention` for ordinary non-secret handovers outside sign-in. Pause input, observation and recording throughout the handover. Never collect secrets through chat, questions, plugins or custom dialogs. Provider authentication and API key approval remain separate.

## Upgrading

- Finish or cancel existing requests and close outstanding sign-in sessions before upgrading. Save work and stop existing desktops. Roll out control, dashboard and rebuilt desktop images together with `bun run images && bun run update`, restart desktops on the new images and reload dashboard tabs.
- Old website requests are retired without resuming work. Ask for the original task again if needed. An interrupted profile change needs owner review. If a screen remains reserved after restart, inspect the old reservation offline before releasing it. Never clear an unrelated manual hold.
- No new migration is needed. Existing browser data and protected vault entries remain on disk. The retired website tools can no longer access those entries. Legacy host reservations still prevent hosting collisions.

## Verification

Run each command separately with Bun 1.5.0. Use the [profile checks](vnc-google-profiles.md#verification) for the Docker and desktop browser exercises.

```sh
bun run gen:agents --check
bun --no-env-file test images/opencode/seed-agents.test.ts images/opencode/screen-privacy.test.ts
bun --no-env-file test scripts/ob-ask.test.ts scripts/ob-chrome.test.ts
bun --no-env-file test apps/control/src/agent-questions.test.ts
bun --no-env-file test apps/control/src/thread-questions.test.ts
bun --no-env-file test apps/control/src/screens.test.ts
bun --no-env-file test apps/control/src/nav/devtools.test.ts
bun --no-env-file test apps/web/src/agent-questions.render.test.tsx
node scripts/verify-mobile-vnc.cjs
```
