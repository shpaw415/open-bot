// Copied into each disposable service. Helpers describe one terminal action.
// No callback, storage handle or ambient authority lives in the isolate.
import handle from "./handler.js"

Deno.serve(async (request) => {
  if (request.headers.has("authorization") || request.headers.has("cookie"))
    return new Response(null, { status: 403 })
  const { input, binding, operation } = await request.json()
  const env = binding
    ? { [binding]: { [operation]: (input) => ({ binding, operation, input }) } }
    : { receipt: (row) => ({ effect: "database.receipt", row }) }
  try {
    return Response.json(await handle(input, env))
  } catch {
    return new Response(null, { status: 422 })
  }
})
