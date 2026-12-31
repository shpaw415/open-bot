# Connect a website in Open-Bot

Ask Open-Bot to connect a website by name. Examples include “Connect my work Outlook”, “Sign in to Etsy” and “Connect Newegg Canada”. For the [built-in services](#agent-command), Open-Bot opens the sign-in page for you. Sign in and confirm your account in one window. Your task resumes automatically.

## How to connect

1. **Check the request.** Review the conversation, site and address. Open-Bot uses your shared desktop. Agents and apps there may see the screen and use your account while it stays signed in, even if you cancel. If you trust this desktop, choose **Connect to [site]**, for example **Connect to Facebook**.
2. **Sign in.** Check the address and the current step. Select a field and type your details. **Paste** applies to the highlighted field. **Keyboard** opens the on-screen keys. **Zoom** enlarges the site's fields. On a phone, tapping a field opens the keyboard. Follow the prompts for verification. Never send passwords or codes in chat.
3. **Check the account.** Choose **Use this account** if it's the right one. Open-Bot continues the task in the same signed-in Chrome profile. Cancel if you're unsure.

Choose **Minimize** or press Escape to hide the window. Choose **Resume sign-in** on the request card to see the current step. Use the same dashboard session before the 15-minute request expires. **Cancel** ends the request without signing you out or undoing anything you submitted. The account stays available until you sign out of the site or its session expires.

The guided window supports specific device and inbox approvals. It does not yet offer QR sign-in. A site may show a QR code for something else, such as setting up an authenticator. Never send a sign-in code or a QR image in chat.

### Google

When [Google profiles in VNC Chrome](vnc-google-profiles.md) are enabled, choose the profile on the connection card or add one there. Only you can decide which account to use. Save open work before changing profiles.

### Outlook

Use **Outlook.com** for personal accounts, including Hotmail. Use **Outlook (work or school)** for an organization’s mailbox. If Microsoft shows saved accounts and offers another sign-in, choose **Continue with email** to enter your address. Open-Bot never selects a saved account for you.

If Microsoft asks for approval, check your device. When the window shows a number, match it in Microsoft Authenticator only if you started the sign-in. If Microsoft asks whether to stay signed in after Chrome closes, choose **Yes, stay signed in** or **No, just this time**. Either choice lets you continue in the current Chrome session. The desktop remains shared during that session.

### Steam

Ask to connect **Steam** for the Store, **Steam Community** for the Community Market, Workshop or Discussions, or **Steam Support** for help. Enter your Steam **account name** and password in the connection window. Your public profile name can be different.

If you receive a Steam Guard phone request, review the location and device in [the Steam app](https://help.steampowered.com/en/faqs/view/7EFD-3CAE-64D3-1C31). Only approve a request you recognize and started. Return to the same Open-Bot window to check the account. If Steam requires a code that the window cannot submit, cancel the request. This check costs no try. Never post a code or QR image in chat.

These connections cover the consumer sites. Steamworks, third-party “Sign in through Steam” requests, QR sign-in and code forms that submit automatically are outside this flow. Signing in does not approve any purchase, sale or trade.

### AI websites

Ask for the product you want to use. “Connect ChatGPT” opens the chat site. “Connect OpenAI Platform” opens the developer dashboard. Claude and Claude Console also have separate connections.

If Chrome is already signed in, check the account before choosing **Use this account**. Otherwise, follow the steps your site offers in the window.

- Choose **Continue to sign-in** or **Continue with email** when offered. Use the email address for an existing account.
- If offered, choose **Send a one-time code**. Enter the code in the window when prompted and submit it. If the code expires, choose **Try again** to request a fresh one.
- If the site requests approval by phone or email, review the request on your device. Approve only a sign-in you started. The window waits for the site to confirm. Never share a sign-in link or code in chat.

The AI guides support passwordless sign-in where available. If your account requires a password, a different sign-in provider or another unsupported check, cancel the request. This costs no try and does not open the full desktop. Signing in connects the website only. It leaves your Open-Bot model, API keys and subscriptions unchanged.

Gemini and Google AI Studio use the existing Google account connection. GitHub Copilot uses the GitHub connection. These keep their usual sign-in steps. Connecting an account never approves access for a third-party app.

## If a step fails

| What happened | What to do |
| --- | --- |
| A required field is empty | Complete the field. You still have the same number of tries. |
| The site rejected your first submission | Correct the field shown and submit it again. If the site needs a fresh form, choose **Try again** first. You have one try left. |
| The site rejected your second submission | Choose **Continue on [site]**. The full site opens in the same window. Check the address, finish signing in and choose **Review account**. Choose **Back to site** to switch accounts or **Use this account** to resume the task. |
| The site is slow or temporarily disables the form | Wait while Open-Bot checks for a response. Your details won’t be sent again. |
| The check times out or the window can’t verify the current step | Choose **Check status** once. It reads the current step without submitting anything. If the result is still unclear, cancel the request and ask for a new sign-in. |
| You switched tabs or briefly lost your connection | Return to the window. It checks your progress and tries to reconnect. If a change might be missing, check what you typed, correct it if needed and choose **I checked the field**. If the connection stays closed, choose **Reconnect**. |
| Sign-in is already open | Continue in the original window, or close it and choose **Reconnect** in this one. |
| A CAPTCHA, account picker without an email option or another unsupported check appears | The window explains that it cannot complete this step. Cancel the request. It costs no try. |
| The site locks the account, requests recovery or shows an unsupported step or unexpected destination | Stop and follow the site's recovery guidance as appropriate. Cancel the request if you cannot continue safely. |

Only two separate refusals confirmed by the site in this request unlock **Continue on [site]**. An empty field, a move from email to password, a redirect, a repeated error, a delay or a lost reply never counts as a new refusal. If the site locks your account, requires recovery or replaces a form during correction, Open-Bot stops. Cancel the request and follow the instructions in the window.

## Agent command

Request sign-in in the original foreground conversation. Workers and council members report a sign-in blocker to the coordinator. Scheduled runs leave a note naming the site so the owner can connect in a normal chat. For public research, use another public source when possible.

These services are enabled by default. Run `ob-chrome --session SESSION login --list` to see the service names, aliases and destinations locally. Use `ob-chrome --session SESSION login SERVICE` once. On `waiting=true`, point to **Connect to [site]** in one sentence in the owner's language and end the turn. For example, “Choose **Connect to Facebook** to sign in here.” Wait for Open-Bot to resume the task. Never ask the owner to manage a browser, switch screens or send a follow-up message. Never search for a login button, choose a provider, supply an arbitrary redirect or operate the screen during sign-in. Check a lost response with `login status OPERATION_ID`. Explain blockers and stop.

| Service | Command argument | First destination | Return page |
| --- | --- | --- | --- |
| Facebook personal | `facebook` | www.facebook.com/login/ | Facebook home |
| Amazon US | `amazon` or `amazon-us` | www.amazon.com/ap/signin | Amazon US home |
| Amazon Canada | `amazon-ca` | www.amazon.ca/ap/signin | Amazon Canada home |
| Google Account | `google` | accounts.google.com/ServiceLogin | myaccount.google.com, preserving the numerical account selection |
| Outlook.com personal | `outlook`, `outlook-personal` or `hotmail` | outlook.live.com/mail/ | Personal mailbox |
| Outlook work or school | `outlook-work`, `outlook-365`, `office365` or `microsoft365` | outlook.office.com/mail/ | Organization mailbox |
| Etsy | `etsy` | www.etsy.com/signin | Etsy home |
| AliExpress | `aliexpress` | www.aliexpress.com/p/ug-login-page/login.html | AliExpress home |
| Alibaba.com | `alibaba` or `aliabba` | login.alibaba.com/newlogin/icbuLogin.htm | Alibaba.com home |
| Newegg US | `newegg` or `newegg-us` | secure.newegg.com/NewMyAccount/AccountLogin.aspx | Newegg US home |
| Newegg Canada | `newegg-ca` | secure.newegg.ca/NewMyAccount/AccountLogin.aspx | Newegg Canada home |
| eBay US | `ebay` or `ebay-us` | signin.ebay.com/signin/ | eBay US home |
| eBay Canada | `ebay-ca` | signin.ebay.ca/signin/ | eBay Canada home |
| GitHub | `github` | github.com/login | GitHub home |
| GitLab.com | `gitlab` | gitlab.com/users/sign_in | GitLab home |
| LinkedIn | `linkedin` | www.linkedin.com/login | LinkedIn feed |
| WordPress.com | `wordpress`, `wordpress.com` or `wpcom` | wordpress.com/log-in/ | WordPress.com sites |
| Discord | `discord` | discord.com/login | Discord home |
| Steam Store | `steam`, `steam-store` or `steampowered.com` | [store.steampowered.com/login/](https://store.steampowered.com/login/) | Store home |
| Steam Community | `steam-community`, `steam-market`, `steam-workshop` or `steam-discussions` | [steamcommunity.com/login/home/](https://steamcommunity.com/login/home/) | Community home |
| Steam Support | `steam-support` or `steam-help` | [help.steampowered.com/login/](https://help.steampowered.com/en/login/) | Support home |
| ChatGPT | `openai` or `chatgpt` | chatgpt.com/auth/login | chatgpt.com/ |
| OpenAI Platform | `openai-platform` | platform.openai.com/login | platform.openai.com/ |
| Claude | `anthropic`, `claude` or `antropic` | claude.ai/login | claude.ai/new |
| Claude Console | `claude-console` | platform.claude.com/login | platform.claude.com/dashboard |
| Z.ai Chat | `zai` or `z.ai` | chat.z.ai/auth | chat.z.ai/ |
| Grok | `grok` | grok.com/sign-in | grok.com/ |
| xAI Console | `xai` | console.x.ai/login | console.x.ai/ |
| Le Chat | `mistral` | chat.mistral.ai/login | chat.mistral.ai/ |
| Mistral Console | `mistral-console` | console.mistral.ai/login | console.mistral.ai/ |
| OpenRouter | `openrouter` | openrouter.ai/sign-in | openrouter.ai/ |
| GroqCloud | `groq` | console.groq.com/login | console.groq.com/ |
| Poe | `poe` | poe.com/login | poe.com/ |
| Perplexity | `perplexity` | www.perplexity.ai/login | www.perplexity.ai/ |
| DeepSeek | `deepseek` | chat.deepseek.com/sign_in | chat.deepseek.com/ |
| DeepSeek Platform | `deepseek-platform` | platform.deepseek.com/sign_in | platform.deepseek.com/ |
| Kimi Console | `kimi` | platform.kimi.ai/login | platform.kimi.ai/ |
| MiniMax Platform | `minimax` | platform.minimax.io/login | platform.minimax.io/ |

Each route uses a fixed HTTPS destination and return address. The US is the default for an unspecified Amazon, eBay or Newegg store. Use the requested region and mailbox type. These connections grant access in the browser only. They do not issue API tokens, Git credentials or third-party OAuth grants. Self-hosted GitLab and WordPress installations, Facebook Business and other regional stores have no built-in route.

[The service catalog](../apps/control/src/nav/desktop-login-sites.ts) supplies the command, agent instructions and controller. New profiles specify the first-party login screens, recognized fields, allowed submit actions, visible refusal messages and signed-in account controls. Microsoft authorization pages must match the selected Outlook client and return address. The browser rechecks the page and controls before submitting and requires a visible account indicator on an allowed return page during review and confirmation. It opens a clean service URL after confirmation. External identity providers, account creation, consent prompts and unrecognized verification methods can interrupt sign-in. Never switch to a generic flow to get past an interruption.

[Other compatible sites](website-login-pilot.md) default to the protected browser, with up to two guided attempts before manual completion inside the private viewer. Explicitly setting `OPEN_BOT_PRIVATE_LOGIN=0` selects the legacy wizard for those other sites. The separate configured one-time report is unchanged.

## When a sign-in page changes

The agent's normal login request includes automatic recovery. You can stay in the same connection window. If a site renames its controls, the [guide](../apps/control/src/nav/login-recovery.ts) can rebuild a combined form or separate username and password steps from the site's visible native fields. It verifies the form twice and rechecks the controls before accepting input or submitting. Only you enter information, submit a step and confirm the account.

The guide can recognize a new login path on the same approved site or follow one clearly labeled sign-in link. If the original page returns HTTP 404 or 410, it can check the service's configured home page once when that page is the root of the same origin. The guide never guesses a URL or allows a new password recipient. A changed host, an ambiguous form or an unverified submission destination can still stop sign-in. Google, Outlook, Steam and passwordless AI connections retain their dedicated checks. Recovery never spends an attempt, repeats a submission or opens the full desktop.

Open-Bot [reports confirmed changes](../apps/control/src/improvements.ts) for a future release, even if the temporary step works. Reports may become public GitHub issues. They identify the built-in service and the category of change using a fixed description. They exclude page addresses, screenshots, account information, conversation details and field values. Matching reports share an issue. If publishing is unavailable, a filed report stays in the local product queue. The login continues independently.

## What access means

- The regular desktop is shared with its apps and agents. A screen hold pauses normal Open-Bot browser and recording tools. Desktop processes with access to the display, debugging port or profile may still observe it. Other Chrome profiles for this desktop account can inherit session data through the existing profile sync. Use a trusted desktop.
- The connection modal shows only the relevant fields from the site's page in Chrome. The owner can tap the account preview to zoom in or out. The dashboard has no local username, password or verification code field for its own autofill to target. The viewer relays input to the site. Never log viewer traffic or record the screen. The sign-in request carries no field values, and no vault login or session transfer is involved.
- When hidden, the modal blanks the fields and closes the viewer. After a dropped connection, it automatically tries once to reconnect to the same step. It never displaces an active viewer or replays a key, paste, submission or account approval. A slow submission gets up to 20 additional seconds after the initial 30-second wait. A device or inbox approval gets up to two minutes. **Check status** can pick up a late result without restarting the same wait.
- After two confirmed rejections, **Continue on [site]** opens the full desktop viewer (VNC) inside the modal. It disables clipboard assistance. Managed Chrome profiles turn off saving new passwords, automatic sign-in and address and card autofill. Previously saved site passwords and password managers can still offer site-specific suggestions.
- Control accepts a sign-in viewer only for the requesting account, thread, owner session and active question. Existing dashboard viewers lose access during sign-in. The normal recorder pauses and skips events cached during the hold. A running video recording or manual takeover must end before opening the tab.
- **Review account** stops viewer access while the owner checks the preview. Returning to the site invalidates the preview. Both guided and full-site sign-in require **Use this account** on the current preview. Control checks the tracked tab, page address, focus and visible sign-in fields. A different document or address requires a fresh review. Open-Bot cannot independently prove account identity. It closes the sign-in tab and opens a clean service page in that profile. The continuation contains a fixed receipt. The agent verifies the account and task before acting. Normal approval rules still apply.
- Cancellation, logout and expiry close the owned tab without sending the continuation. Control records only the question, user, thread and service origin for cleanup after restart. It restores the viewer restriction before accepting connections and retries interrupted cleanup.

The [cancellation investigation and fix plan](desktop-login-cancellation-plan.md) covers stale waiting receipts and proposed ways for the agent to learn the outcome and cancel its own request.

## Verification and rollout

Public sign-in pages and local test fixtures cannot establish live support for every AI account. Check the existing-session path and the email, single-field code with explicit submission, phone and inbox approval steps where offered. Verify that password-only forms, account creation and third-party consent stop the guide without opening VNC or spending a try.

Ship control, web and rebuilt desktop together using `bun run images && bun run update`. Reload dashboards. No schema migration is needed. An older desktop without account review requires an update before Chrome opens. Use the matching desktop image, HTTPS and WebSocket support on the dashboard. To roll back, end pending sign-ins before reverting the three components. Existing signed-in desktop profiles are retained.

The [desktop skill](../images/opencode/seed/skills/desktop/SKILL.md#website-login) pairs each connection card with its command. Keep it aligned with the CLI catalog. After changing a skill description, run `bun run gen:agents`. Booting the rebuilt desktop refreshes the instructions and skill files for existing users. Changing between Personal and Team modes only updates the skills index.

Run the [private viewer checks](website-login-pilot.md#verification) and the following checks in separate processes. The browser tests use local fixtures. Check that the shared desktop disclosure precedes **Connect to [site]**, account review stays in the same modal, and confirmation resumes the task exactly once. A guided success must never connect to desktop VNC. A first rejection focuses the matching field on a verified form when it can be corrected. An expired AI code requires a fresh request. Verify that an unchanged field, a stale alert or a code error on a password step never consumes a second attempt. Only a fresh, matching second rejection permits a desktop connection. Check that minimizing, refreshing or reconnecting never repeats a submission or counts a rejection twice. The noVNC check needs Playwright Core, the computer image, a Chrome executable and X11 tools.

```sh
bun run gen:agents --check
bun --no-env-file test images/opencode/seed-agents.test.ts
bun --no-env-file test apps/control/src/agent-questions.test.ts
bun --no-env-file test apps/control/src/improvements.test.ts
bun --no-env-file test apps/control/src/screens.test.ts
TEST_DESKTOP_LOGIN=1 xvfb-run -a bun --no-env-file test apps/control/src/nav/desktop-login.test.ts
TEST_DESKTOP_LOGIN=1 xvfb-run -a bun --no-env-file test apps/control/src/nav/desktop-guided.test.ts
TEST_DESKTOP_LOGIN=1 xvfb-run -a bun --no-env-file test apps/control/src/nav/login-*.test.ts
bun --no-env-file test scripts/ob-ask.test.ts scripts/ob-chrome.test.ts
bun --no-env-file test apps/control/src/thread-questions.test.ts -t 'desktop login'
bun --no-env-file test apps/web/src/agent-questions.render.test.tsx
bun --no-env-file test images/opencode/desktop-login.test.ts images/opencode/sync-chromium.test.ts
bun --no-env-file test apps/control/src/nav/devtools.test.ts apps/control/src/nav/chrome.test.ts
bun --no-env-file test apps/web/src/website-viewer.test.tsx
bun --no-env-file test apps/web/src/mobile-vnc
node apps/web/scripts/verify-desktop-login.cjs
```

The desktop browser check also exercises ChatGPT in English on desktop and French on a touch screen. It covers the displayed OpenAI sign-in address, an explicit code request, the inbox prompt and account review without a password field or a VNC connection. Local Chrome tests check each AI product’s sign-in and return pages, delayed verification buttons, duplicate form events, expired codes and late consent prompts.

The desktop browser check exercises Steam Store in English on desktop and French on a touch screen. It checks the account name and password labels, simulated Steam Guard phone approval, and review without opening VNC. The Chrome tests cover all three destinations. A phone prompt must follow the owner’s submission. A stale error cannot hide a Steam Guard prompt. Moving or hiding the first error during a correction cannot count as a second refusal. A late denial blocks both guided and manual confirmation.

Before claiming live compatibility, exercise an authorized test account on each service and store. Check redirects, an already-signed-in profile, incomplete steps, a confirmed rejection, device verification, Google account switching, cancellation, reconnection and the resumed task. Exercise repeated refusals, locks and recovery with fixtures to avoid locking a live account. Check physical phone keyboards and password-manager behavior separately. Provider pages, account policies and verification requirements can change.
