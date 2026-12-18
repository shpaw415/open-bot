import {
  isMessageEventName,
  type MessageDecision,
  type MessageEventName,
  type MessagePayload,
} from "@open-bot/plugin-kit/sdk"
import { hasMiddlewareAuth, type TokenEnv } from "./auth"
import { HttpError, readBoundedJson } from "./context"

export type { MessageDecision, MessageEventName, MessagePayload }

const MESSAGE_HOOK_MAP = {
  "message.beforeSend": "beforeSend",
  "message.beforeQueue": "beforeQueue",
  "message.beforeDispatch": "beforeDispatch",
  "message.afterSend": "afterSend",
  "message.received": "onReceived",
  "message.stream": "onStream",
  "message.beforeRender": "beforeRender",
  "message.error": "onError",
  "thread.created": "onThreadCreated",
  "thread.idle": "onThreadIdle",
  "thread.deleted": "onThreadDeleted",
} as const

type MessageHookResult = MessageDecision | void

export type MessageMiddlewareHooks<R> = {
  [E in MessageEventName as (typeof MESSAGE_HOOK_MAP)[E]]?: (
    payload: MessagePayload<E>,
    runtime: R,
  ) => MessageHookResult | Promise<MessageHookResult>
}

const VALID_ACTIONS = new Set(["allow", "cancel", "modify", "confirm"])
const MESSAGE_BODY_MAX_BYTES = 64 * 1024

export function createMessagesRequestHandler<R>(
  hooks: MessageMiddlewareHooks<R>,
  tokens: TokenEnv,
  getRuntime: () => R,
) {
  return async (req: Request): Promise<Response> => {
    if (!hasMiddlewareAuth(req, tokens)) {
      return new Response(null, { status: 403 })
    }
    if (req.method !== "POST") {
      return new Response(null, { status: 405, headers: { Allow: "POST" } })
    }
    let body: unknown
    try {
      body = await readBoundedJson(req, MESSAGE_BODY_MAX_BYTES)
    } catch (error) {
      if (error instanceof HttpError) {
        return Response.json({ error: error.message }, { status: error.status })
      }
      return new Response(null, { status: 400 })
    }
    if (
      !body ||
      typeof body !== "object" ||
      Array.isArray(body) ||
      !("event" in body) ||
      !isMessageEventName(body.event) ||
      !("threadId" in body) ||
      typeof body.threadId !== "string" ||
      !body.threadId.trim() ||
      !("text" in body) ||
      typeof body.text !== "string" ||
      ("messageId" in body &&
        body.messageId !== undefined &&
        typeof body.messageId !== "string")
    ) {
      return new Response(null, { status: 400 })
    }
    const payload = body as MessagePayload
    const hookKey = MESSAGE_HOOK_MAP[payload.event]
    const hook = hooks[hookKey] as
      | ((
          data: MessagePayload,
          runtime: R,
        ) => MessageHookResult | Promise<MessageHookResult>)
      | undefined
    const result = await hook?.(payload, getRuntime())
    if (result === undefined) {
      return Response.json({ action: "allow" })
    }
    const { action, text, reason } = result
    if (
      !VALID_ACTIONS.has(action) ||
      (text !== undefined && typeof text !== "string") ||
      (reason !== undefined && typeof reason !== "string")
    ) {
      return new Response(null, { status: 500 })
    }
    return Response.json({ action, text, reason })
  }
}
