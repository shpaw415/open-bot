import type { Db } from "@open-bot/db"
import { enabled, refuse } from "./chrome-binding"
import { changeProfile, profileList } from "./chrome-profiles"
import { profileLoginOwner } from "./desktop-login"
import type { EventHub } from "./events"
import { screenSessionId } from "./screens"

const respond = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { "cache-control": "no-store" } })
export async function chromeProfileRequest(
  req: Request,
  url: URL,
  db: Db,
  hub: EventHub,
  owner: string,
  browser: string,
  origin: string,
  rootFor: (id: string, wake: boolean) => Promise<string>,
  read: () => Promise<Record<string, unknown>>,
) {
  const valid = () => {
    const user = db.userById(owner)
    const session = db.sessionByHash(browser)
    return (
      user &&
      !user.disabled &&
      !user.mustChangePassword &&
      session?.userId === owner &&
      session.expiresAt > Date.now()
    )
  }
  const post = req.method === "POST"
  const management =
    /^\/api\/desktop\/chrome-profiles\/([0-9a-f-]{36})\/website$/.exec(
      url.pathname,
    )?.[1]
  if (
    !valid() ||
    req.headers.has("authorization") ||
    req.headers.get("sec-fetch-site") !== "same-origin" ||
    !/^https:\/\/|^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(
      origin,
    ) ||
    (post &&
      (req.headers.get("origin") !== origin ||
        req.headers.get("content-type")?.split(";")[0] !== "application/json" ||
        req.headers.has("content-encoding") ||
        !(
          Number(req.headers.get("content-length")) > 0 &&
          Number(req.headers.get("content-length")) <= 8192
        ) ||
        (management
          ? req.headers.get("x-open-bot-sign-in") !== "1" ||
            req.headers.get("x-open-bot-desktop-login") !== "1"
          : req.headers.get("x-open-bot-chrome-profiles") !== "1")))
  )
    return respond({ state: "forbidden", code: "forbidden" }, 403)
  if (!post && (req.method !== "GET" || management))
    return respond({ code: "invalid" }, 405)
  if (!enabled(owner) && !management)
    return post
      ? respond({ code: "update_required" }, 409)
      : respond({ enabled: false })
  const input = post ? await read() : {}
  if (!input || Array.isArray(input) || typeof input !== "object" || !valid())
    refuse()
  if (management)
    return profileLoginOwner(db, management, owner, browser, input)
  const id = post ? input.sessionId : url.searchParams.get("sessionId")
  if (
    typeof id !== "string" ||
    screenSessionId(id) !== id ||
    db.sandboxThread(owner, id)
  )
    refuse()
  const root = await rootFor(id, post)
  if (!valid() || root !== id || db.sandboxThread(owner, root)) refuse()
  const answer = post
    ? await changeProfile(db, hub, owner, root, browser, input)
    : await profileList(db, owner, root)
  if (!valid()) refuse("forbidden")
  return respond(answer)
}
