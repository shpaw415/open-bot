---
name: research
description: Research products, prices, or facts across the web when plain search or a fetch fails. Load before multi-source research, price checks, or when a fetch returns 403, 429, 404, a captcha, or a transport error.
---

Use authorized HTTP first. If advertised, ob-blood can extract text or links from self-contained public HTML on stdin. It cannot fetch a URL. Follow the desktop skill for limits and fallback.

# Web research

Use the source ladder for public pages only. A failed fetch is never evidence of an incorrect password.

## When a site asks for sign-in

- For public research, use another public source. Never request account access just to work around a blocked fetch.
- If the authorized task needs the user's account, reuse the correct signed-in session or load `desktop` for website sign-in. For a listed service, request the named connection once in the original foreground conversation. Open-Bot handles navigation. On `waiting=true`, point to **Connect to [site]** and end the turn. After confirmation, verify the account and resume the original task in the same Chrome profile.
- A login page, account verification prompt or account restriction ends the public retry steps. Never inspect or operate the sign-in screen, retry credentials or switch tools to bypass a restriction. Workers report the blocker to the coordinator.

## Source ladder

1. Plain fetch (`curl` or Bun) of a source's own product or price pages. Static HTML beats JS-heavy pages.
2. `ob-chrome --session SESSION navigate <url>` for JS-heavy or bot-guarded pages. Stay on public pages.
3. `ob-page --session SESSION read` on the loaded page to pull prices and availability from the DOM.
4. The next source on the ladder. Do not fight one site; switch.

## Public fetch status handling

- `403` — access was refused. For a public page that needs a browser, try `ob-chrome --session SESSION navigate <url>`, then `ob-page --session SESSION read` for the data.
- `429` — rate limited. Wait once (`sleep 20`), retry once; if still blocked, continue in the desktop browser like a `403`.
- `404` — wrong URL shape. Try the source's search page or a category page; then move on.
- Transport error or timeout — retry once; then move on.
- Outside sign-in, follow the `desktop` skill for a public human check. If a puzzle appears or the page stays blocked, move to the next public source. Never use this retry procedure during a website connection.
- Results unrelated to the query — the source is a bad fit for the domain; move on.

## Rules

- Never report a price or fact without the source you got it from.
- State the currency and the date when prices can drift.
- Two confirmed sources beat five failed attempts; stop the ladder when the answer is confirmed.
- For public pages, try the appropriate browser step or an alternative source before reporting what you could not verify. Respect access restrictions.
