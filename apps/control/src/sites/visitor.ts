import { readBoundedBytes } from "../body-limit"
import { sha256, verifyPassword } from "../passwords"
import { twoFactorEnabled, verifyCode } from "../two-factor"
import type { Hosting } from "./access"

export const visitorPath = "/api/hosting/visit"

function page(content: string, status = 200, action = "'self'") {
  return new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Private site · Open Bot</title>
<style>body{color-scheme:light dark;background:Canvas;color:CanvasText;font:1rem/1.5 system-ui;margin:10vh auto;max-width:26rem;padding:1rem;overflow-wrap:anywhere}label,input,button{display:block}input,button{box-sizing:border-box;font:inherit;width:100%;padding:.5rem;margin:.3rem 0 1rem}button{cursor:pointer}</style>
<main><h1>Open a private site</h1>${content}</main></html>`,
    {
      status,
      headers: {
        "content-type": "text/html;charset=utf-8",
        "cache-control": "private, no-store",
        "referrer-policy": "origin",
        "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action ${action}`,
        "cross-origin-opener-policy": "same-origin",
        "x-content-type-options": "nosniff",
      },
    },
  )
}

const form = `<p>Use your Open Bot account. This sign-in opens one site and leaves your desktop asleep.</p>
<form data-ob-ui-protected="true" data-ob-secret="" method="post">
<label>Site hostname<input name="host" required autocomplete="off" placeholder="notes.example.org"></label>
<label>Email<input name="email" type="email" autocomplete="username" required></label>
<label>Password<input name="password" type="password" autocomplete="current-password" required></label>
<label>Authenticator or recovery code if enabled<input name="code" autocomplete="one-time-code"></label>
<button>Sign in to this site</button></form>`

// Only a short-lived, single-use handoff is issued. The form never signs
// the browser into control, creates a desktop or fires a login hook.
export function visitors(ctx: Hosting) {
  const { db } = ctx
  let minute = performance.now(),
    total = 0
  const attempts = new Map<string, number>()
  return async (req: Request) => {
    if (req.method === "GET") return page(form)
    const h = req.headers
    if (
      req.method !== "POST" ||
      h.get("origin") !== ctx.dashboard ||
      h.get("content-type")?.split(";")[0] !==
        "application/x-www-form-urlencoded" ||
      (h.has("sec-fetch-site") && h.get("sec-fetch-site") !== "same-origin")
    )
      return page("Sign in from the dashboard origin.", 403)
    const limited = () => page("Too many attempts. Try again in a minute.", 429)
    const refused = () =>
      page(`Check your credentials, second factor and site access.${form}`, 401)
    try {
      const body = new URLSearchParams(
        new TextDecoder().decode(
          await readBoundedBytes(
            req,
            4096,
            undefined,
            undefined,
            AbortSignal.any([req.signal, AbortSignal.timeout(10000)]),
          ),
        ),
      )
      const email = body.get("email")?.trim().toLowerCase() ?? ""
      const password = body.get("password") ?? ""
      const host = body.get("host")?.trim().toLowerCase() ?? ""
      if (performance.now() - minute >= 60000) {
        minute = performance.now()
        total = 0
        attempts.clear()
      }
      if (++total > 60) return limited()
      const count = attempts.get(email) ?? 0
      if (count >= 5) return limited()
      attempts.set(email, count + 1)
      const user = db.userByEmail(email)
      if (
        !user ||
        user.disabled ||
        user.mustChangePassword ||
        !password ||
        !(await verifyPassword(password, user.passwordHash))
      )
        return refused()
      const current = db.userByEmail(email)
      if (!current || current.id !== user.id || current.disabled ||
          current.mustChangePassword || current.passwordHash !== user.passwordHash)
        return refused()
      const route = ctx.registry.resolve(host)
      if (
        !route ||
        route.preview ||
        (route.public && !route.dynamic) ||
        (route.owner !== user.id && !db.hosting.allowed(route.id, user.id))
      )
        return refused()
      if (
        twoFactorEnabled(db, user.id) &&
        !verifyCode(db, user.id, body.get("code") ?? "")
      )
        return refused()
      const code = ctx.access.code(
        { user: user.id, credential: sha256(user.passwordHash) },
        host,
        route,
      )
      // Only exact, registered ASCII hostnames and host-generated hex codes
      // reach this HTML, never the submitted URL, email or login credentials.
      return page(
        `<form data-ob-ui-protected="true" data-ob-secret="" method="post" action="https://${host}/_ob/open">
        <input type="hidden" name="code" value="${code}">
        <button>Continue to ${host}</button></form>`,
        200,
        `https://${host}`,
      )
    } catch {
      return refused()
    }
  }
}
