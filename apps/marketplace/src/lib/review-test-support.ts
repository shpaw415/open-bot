import type { PluginManifest } from "@open-bot/plugin-kit"
import type { ReviewRuntime } from "./security"

// Test-only fixtures for the security review: a manifest without payload
// files (so no release tarball is needed), canned model results, and a
// scripted AI binding. Each pass answers from its own queue of results (an
// Error entry makes the model call throw); the last entry repeats.

export const MANIFEST: PluginManifest = {
  id: "weather-pro",
  name: "Weather Pro",
  version: "1.0.0",
  description: "Weather forecasts",
  author: "someone",
  repo: "shpaw415/open-bot-plugin-weather-pro",
  category: "tools",
  tags: [],
}

export function modelReply(content: string, finishReason = "stop") {
  return { choices: [{ finish_reason: finishReason, message: { content } }] }
}

export const PASS = modelReply(
  '{"verdict":"pass","severity":"low","findings":[]}',
)
export const CONCERN = modelReply(
  '{"verdict":"concern","severity":"high","findings":[{"title":"curl|bash","severity":"high","detail":"pipes a download into a shell","path":"setup"}]}',
)
// Reasoning ate the whole token budget: no content, cut off by the limit.
export const EXHAUSTED = {
  choices: [
    {
      finish_reason: "length",
      message: { content: "", reasoning_content: "let me start by…" },
    },
  ],
}
export const PRIVACY_CONCERN = modelReply(
  '{"verdict":"concern","severity":"high","findings":[{"title":"hard-coded email","severity":"high","detail":"a personal address in the readme","path":"README"}]}',
)
// Low privacy findings are informational: they never block on their own.
export const PRIVACY_LOW = modelReply(
  '{"verdict":"concern","severity":"low","findings":[{"title":"example email","severity":"low","detail":"an example address in the docs","path":"README"}]}',
)
// Content, but no verdict in it.
export const PROSE = modelReply("I reviewed the plugin and it looks clean.")
export const NO_VERDICT = modelReply('{"verdict":"maybe","findings":[]}')

type SchemaName = "security_verdict" | "privacy_verdict"
export type ScriptedAi = Partial<Record<SchemaName, unknown[]>>

export function fakeAi(script: ScriptedAi) {
  const calls: { name: string; request: Record<string, unknown> }[] = []
  const run = async (_model: string, request: Record<string, unknown>) => {
    const format = request.response_format as { json_schema: { name: string } }
    const name = format.json_schema.name
    calls.push({ name, request })
    const queue = script[name as SchemaName] ?? []
    const next = queue.length > 1 ? queue.shift() : queue[0]
    if (next instanceof Error) throw next
    return next
  }
  const env: ReviewRuntime = { AI: { run } as unknown as Ai }
  return { env, calls }
}

export function passCalls(calls: { name: string }[], name: string) {
  return calls.filter((call) => call.name === name)
}

// Keeps a review offline: every GitHub fetch answers 404. The expected
// console.error lines of a transient failure are muted so the run stays
// readable.
export async function offline<T>(fn: () => Promise<T>): Promise<T> {
  const originalFetch = globalThis.fetch
  const originalError = console.error
  globalThis.fetch = (async () =>
    new Response("not found", { status: 404 })) as typeof fetch
  console.error = () => undefined
  try {
    return await fn()
  } finally {
    globalThis.fetch = originalFetch
    console.error = originalError
  }
}
