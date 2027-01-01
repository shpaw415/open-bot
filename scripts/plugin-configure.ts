// Installed as a bundled CLI. Never run code from the current checkout.
import { parseArgs } from "node:util"
import { PLUGIN_ID_PATTERN, SLUG_PATTERN } from "../packages/plugin-kit/src/manifest"

const actions = ["plan", "inspect", "apply", "request", "pause", "resume"] as const
async function main() {
  const [verb, id, ...args] = Bun.argv.slice(2)
  if (!id || !PLUGIN_ID_PATTERN.test(id) || !["verify", "configure"].includes(verb ?? ""))
    throw Error()
  const { values: v } = parseArgs({
    args,
    strict: true,
    allowPositionals: false,
    options: {
      plan: { type: "boolean" },
      apply: { type: "boolean" },
      inspect: { type: "boolean" },
      pause: { type: "boolean" },
      resume: { type: "boolean" },
      request: { type: "string" },
      json: { type: "boolean" },
      stdin: { type: "boolean" },
      "if-current": { type: "string" },
      run: { type: "string" },
      session: { type: "string" },
      workflow: { type: "string", multiple: true },
    },
  })
  const selected = actions.filter((key) => v[key] !== undefined)
  if (selected.length !== (verb === "verify" ? 0 : 1)) throw Error()
  const action = selected[0] ?? "verify"
  const session = v.session ?? process.env.OPEN_BOT_SESSION_ID
  if (session !== undefined && !/^ses_[\w-]{1,128}$/.test(session)) throw Error()
  if (v.workflow && (v.workflow.some((w) => !SLUG_PATTERN.test(w)) || action !== "plan"))
    throw Error()
  if (action === "request" && (!session || !v.request)) throw Error()
  if (action === "apply" ? !v.stdin || !v["if-current"] : v.stdin || v["if-current"]) throw Error()
  let patch: unknown
  if (action === "apply") {
    if (process.stdin.isTTY) throw Error()
    let raw = ""
    const decoder = new TextDecoder("utf8", { fatal: true })
    for await (const part of Bun.stdin.stream()) {
      raw += decoder.decode(part, { stream: true })
      if (raw.length > 65536) throw Error()
    }
    patch = JSON.parse(raw + decoder.decode())
  }
  const token = process.env.OPEN_BOT_LLM_TOKEN
  if (!token) throw Error()
  const base = process.env.OPEN_BOT_CONTROL_URL || "http://open-bot:8787"
  try {
    const response = await fetch(base + "/api/plugins/installed/" + id + "/configuration", {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(90000),
      headers: { "content-type": "application/json", authorization: "Bearer " + token },
      body: JSON.stringify({
        action,
        sessionId: session,
        run: v.run,
        workflows: v.workflow,
        input: v.request,
        revision: v["if-current"],
        patch,
      }),
    })
    const out = (await response.json()) as { state?: string; code?: string }
    if (!out.state || (!response.ok && out.state !== "blocked")) {
      console.log(
        JSON.stringify({
          state: "failed",
          code: /^[a-z_]{1,64}$/.test(out?.code ?? "") ? out.code : "configuration_refused",
        }),
      )
      return 1
    }
    console.log(JSON.stringify(out))
    if (out.state === "failed") return 1
    if (action === "verify") return out.state === "ready" ? 0 : 2
    return ["blocked", "pending", "unverified"].includes(out.state) ? 2 : 0
  } catch {
    console.log(
      JSON.stringify({
        state: "unverified",
        code: "delivery_unknown",
        next: "Read the plan and receipt before retrying",
      }),
    )
    return 2
  }
}
process.exitCode = await main().catch(() => {
  console.log(
    JSON.stringify({
      state: "failed",
      code: "invalid_configuration_arguments",
      next: "Run ob-plugin --help. Apply accepts a JSON patch on stdin only.",
    }),
  )
  return 2
})
