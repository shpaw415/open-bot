// Copied into each disposable service. Helpers describe one terminal action.
// No callback, storage handle or ambient authority lives in the isolate.
import handle from "./handler.js"

function bindings({ input, binding, operation, object }) {
  if (object) {
    // Capture the host-selected name before handing mutable input to code.
    // The proposal never selects the entity, even if the guest forges one.
    const room = input.room
    return {
      ROOMS: {
        getByName(name) {
          if (name !== room) throw Error("Room unavailable")
          return {
            commit: ({ count, alarmMs }) => ({
              effect: "object.commit",
              count,
              alarmMs,
            }),
          }
        },
      },
    }
  }
  if (binding)
    return {
      [binding]: { [operation]: (input) => ({ binding, operation, input }) },
    }
  return { receipt: (row) => ({ effect: "database.receipt", row }) }
}

Deno.serve(async (request) => {
  if (request.headers.has("authorization") || request.headers.has("cookie"))
    return new Response(null, { status: 403 })
  const message = await request.json()
  try {
    return Response.json(await handle(message.input, bindings(message)))
  } catch {
    return new Response(null, { status: 422 })
  }
})
