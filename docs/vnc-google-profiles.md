# Google profiles in the VNC browser

## Connect an account

Open the conversation’s screen and choose **Chrome → Add Google profile**. Give it a name such as Work. Save unfinished work first. Changing profiles closes that conversation’s Chrome tabs and changes the browser session for every website.

Check the chat and Google address, choose **Connect to Google**, finish verification and check the account shown by Google before confirming. If Google asks you to approve on a phone, approve only a request you started. Never paste credentials or codes in chat. Repeat with a second profile such as Personal. You can also choose or add a profile directly in a Google connection request from chat or Request Center.

An owner-initiated connection creates no message. A confirmed chat request resumes the original task. If a Google step is unsupported, follow the [website connection guidance](desktop-platform-login.md). Google can require a fresh sign-in at any time. The profile name is your label, not a verified identity. Check the active account before sensitive work.

## Switch and recover

- Choose **Chrome → Use Work** to return to a saved profile. The conversation remembers the selection through screen eviction or desktop sleep. New conversations still use **Default**, which keeps the existing shared session behavior. Existing accounts there require a new sign-in to use a named profile.
- Work and Personal can run at the same time. To use Work in another conversation, follow **Open chat**, finish or save work there and choose **Release Chrome**. This closes that idle screen and frees its slot. Choose a profile before using the released screen again.
- Return manual control and stop recording or native apps before switching. If a switch was interrupted, release the affected screen before retrying. If the profile shows **Needs review**, check it again or choose another profile. Cancellation can leave Google signed in. A cancelled named sign-in blocks automatic re-use, including in other conversations.
- Under **Manage**, rename or delete a local profile. Release it first and confirm the exact name. Sign out on Google separately if you want to end remote access. Deleting a local profile removes local history and site data. It leaves downloads, previous backups and the Google account in place.

These are Google website sessions in Chrome. They do not configure Chrome Sync, Google API access or model provider accounts. Named profiles keep browser data separate during normal use. Agents and apps on the shared Linux desktop can see the sign-in screen and use local accounts. Only connect accounts you trust this desktop to access.

## Operator rollout

1. Use a local desktop with the matching control service, web dashboard and both desktop images. Remote placement is unsupported. Back up control and the desktop home together with the desktop stopped. Treat these archives as credentials and enable backup encryption.
2. Deploy the additive migration **0068** with the services. Rebuild with `bun run images && bun run update`, restart existing desktops on the matching images and reload dashboard tabs. The feature defaults to off. Set `OPEN_BOT_CHROME_PROFILES` in the Compose environment to a comma-separated list of owner IDs for staged access. Use `1` for all local owners after verification. Recreate control after changing the environment.
3. Check two authorized test accounts on desktop and phone, including MFA, Gmail and Drive identity, switching, cancellation, reconnect and desktop restart. Test lockouts and repeated refusals only with fixtures. Record outcomes without account data. Stop rollout immediately on stale input, session crossover or duplicate task delivery.
4. Release named screens or sleep the desktop before home backups. A live writer can prevent a consistent backup. Restore control and home together offline. Restore pauses enrolled bindings and requires fresh review of local profiles. A missing or mismatched profile directory must never be populated from a different account.
5. To roll back, finish or cancel all requests and explicitly return each enrolled chat to Default. Stop the desktop if this cannot be completed. Disable the flag, preserve the tables and profile directories, and revert the matching builds together. Disabling the flag leaves enrolled selections blocked to prevent implicit fallback.

## Verification

Use Bun 1.5.0 and run the [website login checks](desktop-platform-login.md) in separate processes. The following tests additionally exercise the profile paths. The two Docker variables must point to trusted local desktop images. The tests mount the current scripts into disposable containers and use synthetic site data with external networking disabled. The browser fixture needs Playwright Core and Chrome.

```sh
bun run typecheck
bun --no-env-file test --timeout 60000 packages/db/src/chrome-profiles.test.ts packages/db/src/worker-integration.test.ts
bun --no-env-file test apps/control/src/screens{,-runtime,-capacity}.test.ts
bun --no-env-file test apps/control/src/backup.test.ts
bun --no-env-file test apps/control/src/reset.test.ts
bun --no-env-file test scripts/screen-heal.test.ts
bun --no-env-file test apps/control/src/thread-questions.test.ts -t 'desktop login|profile'
bun --no-env-file test apps/web/src/chrome-profiles.test.ts
bun --no-env-file test apps/web/src/mobile-vnc
node apps/web/scripts/verify-chrome-profiles.cjs
export TEST_CHROME_PROFILE_IMAGE=open-bot-opencode:local
export TEST_CHROME_COMPUTER_IMAGE=open-bot-computer:local
bun --no-env-file test images/opencode/chrome-profile.test.ts
bun --no-env-file test apps/control/src/chrome-profiles.test.ts
```

The [original plan](vnc-google-profiles-plan.md) describes the intended behavior. The shipped controls use POST for all owner mutations and refresh open views on focus and periodically. The data lives in the owner's home under `.config/open-bot-chrome`. The control database holds labels, random identifiers, pairing information and operation metadata. Never copy a named directory into either shared Chromium tree or use a Google account index as its ID.
