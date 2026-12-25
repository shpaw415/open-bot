import { type HarnessSteps, projectHarnessParts } from "./harness-steps"

/** Fetch one complete snapshot from the caller's daemon. Keep the dashboard's
 * CLI activity projection, but skip paging and the normal tool output caps. */
export async function serveConversationExport(
  req: Request,
  base: string,
  headers: HeadersInit,
  sessionId: string,
  live?: HarnessSteps,
) {
  const error = (status: number) =>
    Response.json(
      { error: "conversation export failed" },
      {
        status,
        headers: { "cache-control": "no-store" },
      },
    )
  if (!/^ses_[\w-]{1,128}$/.test(sessionId)) return error(400)
  try {
    const upstream = await fetch(
      new URL(`/session/${sessionId}/message`, base),
      {
        headers,
        signal: AbortSignal.any([req.signal, AbortSignal.timeout(60_000)]),
      },
    )
    if (!upstream.ok) return error(upstream.status === 404 ? 404 : 502)
    const messages: unknown = await upstream.json()
    if (!Array.isArray(messages)) return error(502)
    for (const message of messages) {
      if (
        !message?.info?.id ||
        !Array.isArray(message.parts) ||
        (message.info.sessionID && message.info.sessionID !== sessionId)
      )
        return error(502)
      projectHarnessParts(message, live)
    }
    const snapshot = {
      sessionId,
      exportedAt: new Date().toISOString(),
      messages,
    }
    return new Response(JSON.stringify(snapshot, null, 2), {
      headers: {
        "content-type": "application/json; charset=utf-8",
        "content-disposition": `attachment; filename="conversation-${sessionId}.json"`,
        "cache-control": "no-store",
      },
    })
  } catch {
    return error(502)
  }
}
