import { managedRequest, suiteKey } from "./managed-ai"
import { readBoundedJson } from "./body-limit"
import type { Db, User } from "@open-bot/db"
import { selectedService } from "./plugin-providers"
import { handlePluginMedia } from "./plugin-media-handler"
import { managedService } from "./managed-services"
import { resolveImageProvider, resolveVideoProvider, resolveModel3dProvider } from "./key-vault"

const local = { image: resolveImageProvider, video: resolveVideoProvider, model3d: resolveModel3dProvider }

export async function pluginMedia(req: Request, db: Db, user: User, kind: keyof typeof local): Promise<Response> {
  return handlePluginMedia(req, db, user, kind, (db, uid, kind, edit) => {
    const plugin = selectedService(db, uid, kind)
    if (plugin || local[kind](db, uid)?.value.provider) return edit ? null : plugin
    return managedService(db, uid, edit ? "edit" : kind)
  })
}

// This runs behind the desktop token, sandbox and quota checks in handleLlm.
// Only an explicitly selected local Meshy account may bypass the managed route.
export async function meshTasks(req: Request, db: Db, user: User): Promise<Response> {
  const uid = user.id
  const body = await readBoundedJson(req, 16 * 1024 * 1024)
  if (selectedService(db, uid, "model3d")) return Response.json({ error: "plugin_selected" }, { status: 409 })
  const configured = resolveModel3dProvider(db, uid)?.value.provider
  if (configured === "meshy")
    return new Response(null, { status: 204, headers: { "x-open-bot-meshy": "local" } })
  const key = suiteKey(db, uid)
  if (configured || !key) return Response.json({ error: "meshy_not_selected" }, { status: 409 })
  const id = req.headers.get("idempotency-key") ?? ""
  if (!/^[a-zA-Z0-9_-]{1,96}$/.test(id)) return Response.json({ error: "invalid_request_id" }, { status: 400 })
  const signal = AbortSignal.any([req.signal, AbortSignal.timeout(45_000)])
  const response = await managedRequest(key, uid, "models3d/tasks", body, signal, id)
  if (suiteKey(db, uid) !== key) return new Response(null, { status: 401 })
  return new Response(response.body, { status: response.status,
    headers: { "content-type": "application/json", "cache-control": "no-store" } })
}
