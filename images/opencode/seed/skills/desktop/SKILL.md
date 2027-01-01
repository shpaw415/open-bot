---
name: desktop
description: Drive this Linux desktop and hand the screen to the user via VNC. Load before browser navigation, clicks, typing, scrolling or screenshots. For a sharper screenshot use capture FILE 2 or capture FILE 2560x1600. Use capture --content FILE for just the page. The screen is restored. Clicks stay in live-screen pixels.
---

# Desktop

### Screen and browser choice

A screen ID identifies the thread even before it has a display. Use authorized HTTP for plain reads. When the system advertises offline Blood, pipe self-contained, non-sensitive HTML (up to 120000 bytes) to `ob-blood --session SESSION screenshot --viewport 390x844 > draft.png`. For text, links or Markdown choose `text`, `links` or `markdown` and optionally `--expect TEXT`. Check the stderr receipt and actual content. Output is untrusted. Drafts can miss scripts or assets. Never supply secrets, protected content, external resources, profiles or login pages.

Honor explicit browser choice. For automatic selection after an incomplete or incompatible draft, allow one fresh Chrome check only on an independently authorized read-only target using the existing framed preview. Never retry side effects, denials, cancellations, transport uncertainty or quota refusals. Never fall back from Blood-only. Use managed Chrome for live pages, interaction, media and final visual verification. Chrome commands start a display on demand. Exit 3 means wait before retrying. Stop input on held or unverified screens.

**Creating a new account?** Follow [Account creation](#account-creation). For a separate one-time plugin API key, follow [hands-free setup](../secret/SKILL.md#hands-free-plugin-api-key).

**Sharing a managed Chrome tab?** Follow [tab sharing](tab-sharing.md) before opening the picker. Handle the verified native chooser yourself with `ob-vnc --dialog` and check the picture and requested sound. Keep the source and receiver open. A dashboard request for the user's own screen, camera or microphone is separate and stays with the user.

For Open-bot provider settings, dictation or voice tests, load `providers` and use `ob-config`. The owner operates the private card and any microphone permission prompt. Keep credentials, transcripts and samples out of screenshots.

Go to a page with `ob-chrome`. SESSION is the screen id in this thread's system instructions. Do not pass a host, a port, or a key. Do not print `system1-auth.json`. Do not open DevTools, CDP, port 9222-9231, `vncdo`, or a second browser.

```sh
ob-chrome --session SESSION navigate https://example.com
ob-chrome --session SESSION tab new https://example.com
ob-chrome --session SESSION tab list
ob-chrome --session SESSION tab switch TARGET_ID
ob-chrome --session SESSION tab close SCRATCH_ID
ob-chrome --session SESSION tab close --last
ob-chrome --session SESSION dialog stay
ob-chrome --session SESSION dialog leave --text "the answer"
ob-chrome --session SESSION url
ob-chrome --session SESSION back
ob-chrome --session SESSION forward
ob-chrome --session SESSION reload
```

`navigate` also accepts `--url URL` and a bare domain (the scheme is added). On verified arrival it prints one JSON line with the observed page `url`, `title`, `heading` (first h1), 2500 chars of body `text`, and `navigation.outcome: "ready"` — usually enough to answer without another read. It follows the destination document's loader; requested URLs are not proof of arrival. `navigate`, `tab new URL`, and `reload` exit nonzero with a typed receipt when still loading, blocked by a native dialog, failed, or unknown. Read `navigation.nextAction`: wait/re-inspect a loading document; answer a pending native dialog explicitly with `dialog stay` or `dialog leave`; inspect an unknown outcome before repeating anything. A timeout is not proof of a crash. Do not blindly repeat a navigation, reload, click, submit, or eval, and do not discard a live tab/draft just to recover an observation. A new tab is automatic only when no page target remains; `tab new` is the explicit new-tab command. Connection-only screen recovery can still run before a page action was issued.

Prefer stable IDs from `tab list` for `tab switch ID` and `tab close ID`. Numbers can shift when focus changes. The active marker identifies the CLI target. Chrome can show a different tab on screen. Check focus and explicitly switch by ID before input.

Tabs: `tab new URL` opens a second tab (a blank one with no URL) and switches to it — same JSON line as navigate. `tab list` (or bare `tab`) lists them with 1-based indexes and marks the active one — URLs show origin + path only (query/fragment redacted so unrelated sign-in tabs never leak tokens); add `--full` (`tab list --full`) when a complete URL is genuinely needed; `tab switch 2` moves to a tab by index or a url/text substring; `tab close 2` closes one (no number closes the active tab) and prints where the screen landed. Closing the LAST tab exits the browser (the next `navigate` relaunches it on `about:blank`), so it is refused — `{refused:true, code:"last_tab", nextAction:"tab close --last"}`, exit 1, nothing closed — until you pass `tab close --last` (or `tab close N --last`); indexed closes of a non-last tab are unchanged. `tab new` opens `data:` and `about:` URLs too (a blank tab that is then navigated, so `data:text/html,…` pages work without a server); any other scheme is a typed receipt (`navigation.code:"unsupported_url_scheme"`, exit 1) that opens nothing. `tab open` is an alias of `tab new`, `tab select` of `tab switch`. Every other command — `navigate`, `url`, `back`, `ob-page` — follows the active tab, so `tab switch` before going back to work on the first one. The old flat verbs still work: `newtab`, `tabs`, `switch`, `closetab`.

Native dialogs (`alert`, `confirm`, `prompt`, `beforeunload`): no command ever auto-accepts one. When a receipt says `navigation.outcome:"blocked_dialog"`, answer it yourself with `ob-chrome --session SESSION dialog stay` (cancel — keeps the page and its draft) or `dialog leave` (accept — on a `beforeunload` this lets the blocked navigation or reload proceed; `prompt` needs `--text "the answer"`, and an `alert` only has `leave`). One JSON line: `dialog:{type, hasBrowserHandler}`, `action`, `state`, and `navigation:{outcome, dispatch, documentChanged}` — read `navigation.outcome` like `navigate`'s, because a `leave` can release a navigation that is still loading or opens another dialog. Exit 0 means the screen's recorder confirmed the dialog closed; exit 1 is a refusal that sent nothing (`code:"no_dialog"` when no dialog is known open — safe to repeat; `prompt_text_required`, `alert_only_leave`); exit 2 means the answer was handed over but the dialog is still recorded open or the recorder lost coverage — do not resend blindly, check `ob-page read` or the screen. The recorder must have been attached to the tab when the dialog opened for the command to know it; a dialog that opened before it attached is reported as `no_dialog` — fall back to `ob-vnc key Escape` there. Never type a dialog's message, default text, or answer into a reply.

## Screen recording

Record the whole screen (browser plus native apps) to video when stills are not enough to debug what happened:

```sh
ob-record --session SESSION start
ob-record --session SESSION start --fps 5 --duration 120 --output debug.mp4
ob-record --session SESSION status
ob-record --session SESSION stop
ob-record --session SESSION list
```

`start` prints one JSON line with the output `file`; defaults are 15 fps and a 600 s auto-stop (`--duration SEC`, max 3600), 1920x1200. Files land in `~/.open-bot/recordings/SESSION/` unless `--output FILE` names one (relative names land there too; absolute paths must be under `/home/agent` or `/tmp`; `.mp4`, `.webm`, or `.mkv`). One recording per screen: a second `start` refuses until `stop`. `stop` finalizes the file and prints its `bytes` and `seconds`; `status` reports a live recording's elapsed time and growing size; `list` shows finished recordings. Start a recording before reproducing a flicker, animation, or timing bug, drive the screen normally, then `stop` and hand over the file path. Recording refuses to start while the user holds the screen, and stopping the screen stops the recording cleanly (the file is kept).

## Devtools

Use `ob-chrome --session SESSION emulate color-scheme light` or `dark` on the selected tab to check native `prefers-color-scheme` styling. Compare `observed` in the JSON receipt before capturing. `emulate color-scheme auto` restores the system preference. A browser restart clears the override.

The screen keeps a DevTools recorder running, so when a page misbehaves, read the browser's own data before guessing:

```sh
ob-chrome --session SESSION console
ob-chrome --session SESSION console --level error
ob-chrome --session SESSION console --all
ob-chrome --session SESSION console --since +10m --origin http://127.0.0.1:33753
ob-chrome --session SESSION network
ob-chrome --session SESSION network --filter api 6 --body
ob-chrome --session SESSION metrics
ob-chrome --session SESSION dom --selector "main article"
ob-chrome --session SESSION eval "location.href"
ob-chrome --session SESSION cache clear --reload
```

`console` prints page console messages, uncaught errors and failed resource loads of the CURRENT DOCUMENT — the active tab since its last main-frame navigation, so errors from an earlier page or a killed loopback server on another port no longer lead the list (#293). Pass `--frame` on `console` or `network` to filter to child iframe traffic only (including opaque sandboxed OOPIFs); `url --frame[=MATCH]`, `reload --frame[=MATCH]`, and `eval --frame[=MATCH] "JS"` target a child iframe directly (`--frame` is strictly boolean and selects the first child iframe; use `--frame=SUBSTR` with `=` to match by URL/title substring). One JSON line: `scope` (`document` by default), `window:{since, shown, total}`, then `console` rows oldest first (`n`, `ts`, `level`, `text`, `url`); `n` is the row's position in the printed window, not a repeat count, and it restarts at 1 per scope. Widen with `--all` (whole journal), `--since ISO` or `--since +10m` (relative or absolute; UTC), and narrow with `--origin URL` (only entries from that origin), on top of `--level` and `--limit`. `scope:"journal"` with a `note` means the recorder had not attached to the tab, so the document start is unknown — use `--since`/`--origin` to narrow instead. `network` prints recent requests (`n`, `method`, `url`, `status`, `type`, `bytes`, `ms`, `fail`); `network N` gives that one request in full with request/response headers, and `--body` adds the response body. `metrics` is the live JS heap, DOM node, listener and layout counts — a growing heap or climbing layout count names the leak without touching the page.

`dom` reads the live DOM: the whole page HTML by default, `--text` for full body text, or `--selector "css"` / a bare selector for the matched elements' HTML (`--limit N`, default 20). `eval "JS"` runs JavaScript in the page and prints one JSON line `{url, value}` — the expression result is under `.value`, not at the root. When a script or poll parses the line, either read `.value` or pass `--raw` (`eval 'JS' --raw`) to get the JSON value alone. It is also the way to change the DOM: set attributes, classes, values, inject or remove nodes, call the page's own APIs. `eval` throws with the real page error on exceptions. Large outputs are truncated — narrow the expression instead of dumping.

`cache clear` busts the browser HTTP cache for dev (`--reload` reloads fresh in the same call); `cache clear --origin URL` wipes one origin's stale app data (cache storage, service workers, localStorage, IndexedDB) instead. Cookies survive unless `--cookies`. `reload --fresh` is a plain hard reload.

## Mobile viewport (device emulation)

For design and responsive work, put the page in a phone viewport — the DevTools device toolbar, from the CLI:

```sh
ob-chrome --session SESSION viewport mobile
ob-chrome --session SESSION viewport list
ob-chrome --session SESSION viewport iphone-14 --landscape
ob-chrome --session SESSION viewport 390x844 --dpr 3
ob-chrome --session SESSION viewport rotate
ob-chrome --session SESSION viewport
ob-chrome --session SESSION viewport off
```

`mobile` with no device is the default phone (iPhone 14, 390x844); `list` prints the presets (`iphone-se`, `iphone-14`, `iphone-14-pro-max`, `pixel-7`, `galaxy-s23`, `ipad-mini`), each with its real size, pixel ratio, touch and user agent. A bare `WxH` size is a custom mobile viewport (`--dpr N` sets the pixel ratio, `--landscape`/`--portrait` flip it, `--desktop` makes it a plain resize with no mobile metrics or touch). `rotate` swaps width and height; bare `viewport` reports the live state; `off` returns to the desktop viewport. The printed JSON line carries the measured `width`/`height`/`dpr`/`touch`/`userAgent`, so check it before judging a layout. The mode sticks across navigations and tab switches until `off` — remember to turn it off when the design check is done — and every other tool sees it: `ob-page read` reports the mobile viewport, `eval` media queries match the phone width, and a scaled capture (`capture FILE 2`) shoots the mobile page. Do not use an explicit-size capture (`2560x1600`) while it is on: that capture resizes the viewport itself and fights the emulation.

Row numbering is the printed window: pass the same `--filter` when drilling in, and re-run plain `network` first when new requests arrived. Bodies are best-effort — a response whose body was already evicted says so; run `network N --body` again right after the request. `console|network --clear` empties the buffer.

Read and act on the page with `ob-page --session SESSION`: it controls the browser DOM directly, no screenshots or OCR needed.

```sh
ob-page --session SESSION read
ob-page --session SESSION read --frame
ob-page --session SESSION read --selector "input[type=checkbox]"
ob-page --session SESSION read --name "Export"
ob-page --session SESSION scroll down 3
ob-page --session SESSION click 7
ob-page --session SESSION click --frame 7
ob-page --session SESSION type 3 "some text"
ob-page --session SESSION type --frame 3 "some text"
ob-page --session SESSION type 3 ""
```

`read`, `scroll`, `click`, `type`, and `upload` accept `--frame` (or `--frame=SUBSTR`) immediately after the verb (or anywhere on `read`) to target a child iframe, including opaque sandboxed plugin iframes (`type-secret` refuses `--frame` because secrets belong in native vault dialogs, not plugin iframes). `read` prints one JSON line: url, title, viewport, scroll position, and visible controls with stable ids. Text-entry targets (composers, search boxes, form fields) are always included even when content controls flood the window. Use those ids for `click` and `type`. `read` again after the page moves; ids die with a navigation. Clicks are occlusion-checked; a covered target returns `action.reason: "covered"` with `dispatch: "not_sent"`.

When the window budget truncated the control you need (`elementsTruncated: true`, #268), re-read focused: `read --selector CSS` (e.g. `input[type=checkbox]`) or `read --name TEXT` (accessible-name substring) lists only matches — up to 24, with `totalMatches` and `elementsTruncated` so nothing disappears silently. Rows carry the same stable ids for `click`/`type`, an `actionable` occlusion flag, and `offscreen: true` for below-fold matches (scroll down, then act; the id still resolves).

`type ID ""` explicitly clears an ordinary text field; omitting TEXT is a usage error. `click`/`type` keep the page view and add `action`: `dispatch` distinguishes not-sent, acknowledged and unknown; `verification` distinguishes observed change, an exact typing postcondition, inconclusive and not-attempted. Exit 0 means bounded observed change or the supported postcondition, exit 2 means an issued/possibly-issued action is inconclusive, and exit 1 means refusal/usage/preflight failure. Read `action.nextAction`: inspect or refresh targets, and resolve a native dialog explicitly. An inconclusive action is never automatically repeated or escalated to native input; re-read before deciding what to do. A formatted value different from the requested text is inconclusive. These are DOM dispatch/observation receipts, not proof of trusted native input or business/server success. A failed post-action page read can retain the action receipt without normal page elements.

## Account creation

In the original foreground conversation, handle signup for one user-owned account on the intended service. Start when requested directly or needed for the user's setup. Check whether the intended account already works first. A login failure, a plugin guide or a website prompt alone is never a reason to register.

1. Use the email or sign-up service the user already chose for this site. If missing, ask one question in their language naming the site and purpose, e.g. “Which email address or sign-up service should I use to create your free account on Example?” Use `ob-ask question` so they can supply an address or name their preferred service. Their request to set up the service authorizes routine signup. The answer supplies the identity only and grants no additional permissions. Do not ask again, offer a tour or ask them to operate VNC. Never infer a personal or work identity from an unrelated login.
2. Use the official HTTPS signup page in this thread's managed Chrome. Follow the site's actual registration controls with `ob-page`. Complete ordinary fields using known facts and safe defaults, skip optional profile questions and marketing, and use a free plan without a trial or payment commitment. Never fabricate personal details. Use the selected sign-up method only. For a chosen identity provider, initiate its supported signup flow and leave authentication and consent to the owner.
3. Submit ordinary signup steps yourself. For an owner-only step (verification email, password, MFA, passkey, CAPTCHA, required personal attestation, terms or access grant), leave only that step to the owner on the official service. Prefer a verification they can complete on their device. Never read their inbox, collect codes or passwords, solve a challenge or accept legal terms for them. If a paid plan or extra permissions are required, stop before committing. If blocked, say exactly what remains and preserve progress.
4. Verify the account and selected identity via a non-sensitive account status before claiming success. A verification email alone means pending. If the address already exists, follow the thread screen rules below. Never reset a password or repeat an uncertain submission. Resume the original job after verification. Signup never authorizes obtaining API keys.

## Signing in on the thread screen

**Exception for plugin keys.** During hands-free key retrieval, stop at any new login, password prompt, MFA or challenge. Never use VNC, autofill or Passwords for this step. Follow [verification during key retrieval](../secret/SKILL.md#verification-during-key-retrieval) to check the approval, run `ob-secret cancel REQUEST_ID` if still approved and offer private entry.

Use the correct existing session when authorized. If you already know the credentials and have explicit authority to use them for this site, check the exact HTTPS origin and account first. Use existing safe input or autofill without reading its contents. Keep passwords out of command arguments, scripts, logs, recordings and chat. Never extract saved credentials, cookies or verification codes, guess a password or retry a rejected login.

Only if the owner explicitly asks to share one website login through Passwords, Bitwarden or 1Password, load [`passwords`](../passwords/SKILL.md) before using `ob-password request`. The original foreground chat must verify the exact HTTPS origin and have a trusted consumer for the JSON pair. Explain the disclosure first. The command blocks for dashboard approval (shell timeout at least 270 seconds). Do not run it standalone, send the pair to a single field, or retry after denial, expiry or uncertain delivery.

If you cannot sign in safely, or a human check, MFA, phone approval or passkey is required, open the official site in this thread’s Chrome. Tell the user this desktop is shared and other apps may see the screen or use the signed-in session. Ask them to stop Live Assist and Teach, take control in VNC, finish on the site and give control back. End the foreground turn with `![screen](open-bot://screen)`. Never ask for secrets, screenshots or codes in chat, cards, plugins or custom dialogs.

Stop all input, observation and recording during the handoff. Wait until control returns. Check the intended account using a non-sensitive indicator before continuing. Leave profile selection to the owner. A login grants no additional permissions. Background work must report the blocker to the original conversation.

## Human checks and navigation outside sign-in

Outside sign-in, handle a non-secret human check in order. (1) a single "I'm not a robot" / "I am human" checkbox or button — click it yourself (`ob-page click` on its id; when it has no DOM id, e.g. inside a Turnstile frame, capture and click its box with `ob-vnc`), wait a few seconds, re-read, and carry on with the task when it clears (some forms still need their own Verify/Submit click after the box is checked — click that too); (2) still standing — reload or re-read once and click it once more, two clicks at most on the check itself; (3) only then the person. The moment the check escalates into solving — select-the-images grids, a puzzle slider, type-the-characters, an audio challenge — stop input on it: never solve, bypass, forge, or buy your way through those. Hand over with the screen marker and say what you already tried. An `ob-nav` run clicks a simple human checkbox on its own now too; a puzzle-solving goal is still refused outright (`needs_user`).

Reserve `ob-nav --session SESSION --goal "what to do on the page"` for a real multi-step page goal (search, compare, fill a flow) — it costs a decision-model run per step and ~20s per call. Never use it for a single quote, heading, or title: navigate already returns those. Put the page URL in the goal when you know it (or pass it as `--url URL`).

Read the one JSON line it prints. Do not narrate steps. The JSON may include `requested_url` (the url the goal named) and `motive: "redirect"` — the site redirected the browser itself. Trust the final `url` and `title`; a redirect is not a failure. If the run strays from the goal url, ob-nav navigates back and retries once on its own before giving up.

- `done`: tell the user the result.
- `needs_user` at a login page means follow the thread screen rules above. For other blockers use the human-check rules.
- `held`: the user has the screen. Stop. Do not click, type, or end with another screen link.
- `need_text`: for ordinary non-secret text supplied by the user, run again with `--value "text"`. Use VNC for sign-in when the user is needed. Never request or relay credentials.
- `blocked` with `no url`: run `ob-nav` again with the page URL in the goal. Do not open the browser yourself.

Trust the observed JSON `url` and `title` together with the receipt's `navigation.outcome`. `ob-page read` can return an empty `elements` list with outcome `loading` before a root/body is readable; that is not a completed empty page. A dark screenshot is not a failed navigation. For a blank/loading page, inspect or wait according to the receipt instead of repeating an uncertain navigation. A native beforeunload confirmation is resolved explicitly with `ob-chrome dialog stay` (preserves the draft) or `dialog leave` (lets the navigation proceed); no browser command auto-accepts it. Do not call the screen dark.

Outside sign-in, use only `ob-vnc --session SESSION` for pixels when the DOM path fails. Do not call `vncdo`. Do not pass `-s`, a host, or a port. Do not use `$OPEN_BOT_VNC`. Do not print secrets. Twenty fallback actions per task is the budget. Only after that, stop input and end with `![screen](open-bot://screen)`.

`vncdo` reads `host:5902` as display 5902, not port 5902. Port 5900 is not this thread. `ob-vnc` already has the address.

## Screenshot resolution

Capture to the path named in the system line, then read that PNG as-is. Do not resize, threshold, or upscale it.

The last argument sets the resolution for that shot only. The live screen is restored.

Every capture prints one line: `capture WxH live WxH factor N offset X,Y dpr D`. `factor` is the real ratio between capture pixels and the viewport, measured from the shot itself (a `2560x1600` shot over a 1911-wide screen prints `factor 1.34`; asymmetric viewports print `factor x1.34 y1.49`). `dpr` is the page's devicePixelRatio (browser zoom): when it is not 1, viewport CSS pixels are NOT live screen pixels — the capture prints a note with the exact transform. The browser window sits at an offset inside the desktop, so scaled and viewport shots are NOT aligned with the live screen: image coordinates must go through the factor/dpr conversion AND the offset before a click. Do not do that math by hand — convert with `map`, and verify with `hit-image`:

```sh
ob-vnc --session SESSION map IMAGE_X IMAGE_Y
ob-vnc --session SESSION hit-image IMAGE_X IMAGE_Y
```

`map` prints `live X Y` — click with those. `hit-image` prints the same line plus the JSON element under it, so you can confirm the target before clicking. Full-desktop captures (no resolution argument) print `factor 1 offset 0,0`; their image coordinates are already live coordinates and `map` is unnecessary.

A scaled (`2`/`3`), `--content`, or explicit-size capture first prints one `facts {…}` line: the clip it framed and the viewport as the page measures it once the shot is done (`innerWidth`, `clientWidth`, `scrollbar.width`, `dpr`) — never infer a scrollbar from a PNG's width, read it there (`scrollbar.width: 15` means the layout is `clientWidth` wide, not `innerWidth`). Under an emulated viewport the capture itself disturbs Chromium's emulation (a classic scrollbar appears, the layout shrinks); the screen's recorder undoes that before the line is printed and the receipt says `restore: {"state":"restored"}` with a note, so a measurement taken after the capture agrees with one taken before. `viewport: null` with a warning means the page could not be measured at capture time (blocked or navigating) — do not infer a viewport from the PNG's width. `restore.state: "unverified"` plus a warning means the restore was not confirmed (no recorder answered, the recorder refused, or the page still measures differently afterwards) and the layout may be wrong for the emulated device — re-run the same `ob-chrome viewport …` command before measuring.

An explicit-size capture (`2560x1600`) resizes the captured window's viewport for the shot and restores it after — any on-page FPS counter or animation timing you read right after one is falsified by it. When a job needs honest FPS numbers, take one sacrifice capture, wait ~15-20 seconds, then read the counter; or read it before any capture. Scaled (`2`/`3`) and full-desktop captures do not resize anything. If a capture warns it is byte-identical to the previous one while the page animates, the screen may be showing a stale frame — cross-check with `ob-chrome eval`/`ob-page read` before concluding the page did not change.

`ob-page read` lives in yet another pixel space: viewport (CSS) pixels, not live-screen ones. To turn a viewport coordinate into an `ob-vnc move/click` point, take `offset X,Y` and `dpr D` from any capture line: `live = offset + viewport × dpr` (at `dpr 1` that is plain addition). Under browser zoom the sizes still match — the dpr is what changes — so never assume viewport == live without reading `dpr`. You rarely need this: `ob-page click`/`type` take element ids directly, and `map`/`hit` cover everything you read off a screenshot (`hit` reports its `dpr` and the viewport point it used).

- omit the resolution: lossless 1920x1200 grab of the desktop
- `2` or `3`: browser at that pixel density
- `2560x1600`: browser viewport for that shot. Clicks still use live-screen pixels

```sh
ob-vnc --session SESSION capture /tmp/open-bot-screen.png
ob-vnc --session SESSION capture /tmp/open-bot-screen.png 2
ob-vnc --session SESSION map 1545 622
```

Click (live coordinates, straight from `map`):

```sh
ob-vnc --session SESSION move X Y click 1
```

To confirm what a click hit, check the point in the same call:

```sh
ob-vnc --session SESSION move X Y click 1 && ob-vnc --session SESSION hit X Y
```

`hit X Y` takes live-screen pixels and prints one JSON line with the element under that point (tag, id, label, text). `hit-image` is its scaled-capture twin and takes image coordinates straight from the last scaled capture. Use them after a click on a small target and before typing; if they report the wrong element, recompute the coordinates (`map` again on a fresh capture) and click again. If the raw element is not the target, the `ancestor` field names the nearest clickable element above it — some sites take clicks on a container (delegated handlers), and `ob-page click` handles that case on its own.

Type, paste, and keys:

```sh
ob-vnc --session SESSION type "text"
ob-vnc --session SESSION paste "https://example.com"
producer-of-text | ob-vnc --session SESSION paste --stdin
ob-vnc --session SESSION key ctrl-l
```

`paste --stdin` reads the text on stdin instead of an argument — use it when the text is confidential (a value from another command) so it never appears in a process listing or shell history; never echo or log it. Keep website credentials off the clipboard. Neither `paste --stdin` nor `type-secret` accepts a Passwords JSON pair as a login.

`key` accepts common names like `Return`, `Escape`, `Backspace`, `PageDown` — they are normalized for you. `ctrl-plus` works too (it sends the Ctrl+equal zoom chord). Chords keep their modifiers (`shift-Tab` tabs backwards). Keyboard focus is the usual trap: Tab past the page's last focusable element leaves the page for the browser chrome, and from there keys land nowhere even though every command exits 0 — if keys stop having any effect, check `document.hasFocus()` with `ob-chrome eval`, and restore page focus by clicking an element (`ob-page click ID` or `ob-vnc move/click`) before sending more keys. Changing the emulated viewport does not move keyboard focus by itself; a lost focus after a viewport switch is the same trap, fixed the same way. Drag with `ob-vnc --session SESSION drag X1 Y1 X2 Y2` (or `drag X2 Y2` from the current pointer). A `WxH` capture needs width 640..3840 and height 480..2400 — for narrow 320/390 CSS checks, capture 640 wide at 200% browser zoom and read the printed `dpr`. For file inputs on web pages, prefer `ob-page upload ID /home/agent/path` (DOM assignment, no native window). Native dialogs (file choosers) are separate X windows and key input follows X focus: `ob-vnc --session SESSION windows` lists them and `ob-vnc --session SESSION focus WINDOW_ID` focuses the dialog before typing a path into it, or `file-dialog PATH` commits a path into it in one call with a receipt (below).

Input honesty (#230/#247/#253): `key`, `type`, `click`, `drag`, and `paste` refuse (exit 3, `browser-window-not-focused`) **before sending anything** when the browser window does not have X focus — the exact shape behind the old false successes where every command exited 0 but nothing landed. Inspect the foreground first. For page input reselect the intended tab by ID. For the managed share chooser follow [tab sharing](tab-sharing.md). Typing into a native dialog on purpose? Focus it (`ob-vnc focus WINDOW_ID`) and re-run the same command with `--dialog`, which bypasses the gate. `paste` answers with one JSON receipt: `pasted: false` + exit 2 means a length check saw no change in the focused editable (confirm with `ob-page read` before retrying — the check reads lengths only, never the text); `click` prints `{clicked, activeElement}` so a click that focused nothing is visible instead of silent.

Delivery receipts (#240/#207/#244): a pure `key` sequence prints `{"key":[…],"dispatched":true,"activeElement":"TAG"}` — `activeElement: "BODY"` after a key that should have moved focus means the keys landed outside the page (the trap above), and `dispatched: false` (exit 1) means xdotool refused a key name, so nothing is confirmed as sent. A `ctrl-v` chord is judged like `paste`: `pasted: false` + exit 2 means the page took nothing (serve the clipboard with `ob-vnc paste` first). `drag X1 Y1 X2 Y2` sends real motion (eight interpolated pointer moves between press and release) and prints `{dragged, dispatch: "acknowledged", from, to, observed: "unverified"}`: the input channel took the sequence, the page's reaction is not observed — verify it (`ob-page read`) or pass a page postcondition, `drag X1 Y1 X2 Y2 --expect SELECTOR`, which exits 0 only when the selector is on the page and exits 2 with `observed: "expect unmet"` otherwise (then read the page; never repeat the drag blindly). Native Save/Open File chooser: `ob-vnc --session SESSION file-dialog /home/agent/workspace/out.png` focuses the window titled exactly `Save File`/`Open File` (and the other toolkit titles), types the path — never through the clipboard — and presses Return. Success follows the chooser's kind: a Save chooser is `committed: true` only when it is gone AND the file is new or rewritten; an Open chooser when it is gone (it creates no file). Every other outcome exits 2 with `committed: false` and what was seen: `no Save/Open File window found` lists the open windows (a page titled "Open…" or "Save…" is never taken for the chooser), several choosers open with none active is a refusal (make the right one active with `ob-vnc focus WINDOW_ID`), `download in progress` means a `<name>.crdownload` is still being written — read the file again instead of retrying, and `file present but unmodified since before the command` means the target already existed and the chooser saved somewhere else — capture and read the dialog before retrying.

Paste exits. Do not run `xclip` or `xsel`. They stay running and the thread stops answering.

When tabs crash with "Aw, Snap" or the desktop crawls, check this container's real memory budget with `ob-memory` — `free -h` reports the host's RAM, not the container's cgroup cap.

Replace SESSION with the screen id from the system line. Do not replace it with a port. Scroll with `key` and the wheel keys `up` and `down` after moving to the target. Coordinates for `move`, `click`, and `hit` are live-screen pixels; scaled-capture coordinates must go through `map` first. A `2` capture is for reading. Chain `ob-vnc` commands with `&&` in one bash call; each bash call is one step, and long jobs die at the step limit if every click costs two calls. Capture before a click or type sequence and again after it; a fresh capture between commands inside the same call is wasted. Capture again after every action that could move the page. If clicks or keys stop changing the page, run `ob-vnc --session SESSION recover` once (it releases stuck modifiers), then retry the action once; if the page still does not change, stop input and end with `![screen](open-bot://screen)` instead of hammering a dead screen. If `ob-vnc` says there is no screen, stop. Do not try another port. Right after a relaunch, the screen may still be provisioning: `ob-chrome`/`ob-page`/`ob-vnc` wait for it (up to ~90 s) on their own, and if it is still not up they exit 3 with `state: "provisioning"` — that is a waitable state, not a page failure: rerun the same command once after ~30 s (or check `ob-thread screen SESSION`); never switch screens or guess a port. Do not start Xvfb, x11vnc, websockify, chromium, or google-chrome. A standalone Chrome window is an app: `ob-app --session SESSION launch chrome`.

For a screen handover, stop input and end the reply with this marker.

```
![screen](open-bot://screen)
```

That embeds the live screen in the chat. Wait until they say they are done on the screen.
