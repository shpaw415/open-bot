"no action"
import { marketplaceWriteAuth } from "../../../lib/auth"
import { requestVendor } from "../../../lib/vendor-review"
import {
  vendoredDeclarationError,
  type VendoredNpmFile,
} from "@open-bot/plugin-kit"

export async function onRequestPost({
  request,
  env,
}: EventContext<Env, string, never>) {
  const writer = await marketplaceWriteAuth(
    env.DB,
    request,
    env.MARKETPLACE_TOKEN,
  )
  if (!writer?.userId)
    return Response.json(
      { error: "Marketplace account key required" },
      { status: 403 },
    )
  const file = await request.json().catch(() => null)
  const error = vendoredDeclarationError(file)
  if (error) return Response.json({ error }, { status: 400 })
  try {
    const result = await requestVendor(
      env,
      file as VendoredNpmFile,
      writer.userId,
    )
    if (typeof result === "string")
      return Response.json(
        { error: result },
        { status: result.includes("limit") ? 429 : 400 },
      )
    return Response.json(result, {
      status: result.status === "pending" ? 202 : 200,
    })
  } catch {
    return Response.json(
      {
        error:
          "Could not confirm package request; check vendored info before retrying",
      },
      { status: 503 },
    )
  }
}
