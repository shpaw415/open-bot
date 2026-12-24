import type { EventHub, EventsSocketData, HubSocket } from "../events"

// One approved login per owner. The browser gets opaque change markers,
// never event payloads or an authority to subscribe by guessed thread ID.
type View = {
  key: string
  expires: number
  revision: string | null
}
type Watch = {
  socket: HubSocket
  views: Map<string, View>
  online: boolean
}

function changedThread(frame: string, watch: Watch) {
  const { type, properties } = JSON.parse(frame)
  if (type === "opencode.up" || type === "opencode.down") {
    watch.online = type === "opencode.up"
    for (const view of watch.views.values()) view.revision = null
    return
  }
  let thread: unknown
  switch (type) {
    case "message.updated":
      thread = properties?.info?.sessionID
      break
    case "message.part.updated":
      thread = properties?.part?.sessionID
      break
    case "session.updated":
    case "session.deleted":
      thread = properties?.info?.id
      break
    case "message.removed":
    case "message.part.removed":
    case "session.idle":
    case "session.status":
    case "session.error":
      thread = properties?.sessionID
      break
  }
  const view = typeof thread === "string" && watch.views.get(thread)
  if (view) view.revision = null
}

export function fleetEvents(
  hub: Pick<EventHub, "attach" | "detach">,
  eligible: (thread: string) => boolean,
  now = () => performance.now(),
) {
  const owners = new Map<string, Watch>()
  const lease = 7000
  function remove(owner: string, watch: Watch) {
    if (owners.get(owner) !== watch) return
    owners.delete(owner)
    hub.detach(watch.socket)
  }

  // Call only after a successful latest-page read. Tabs sharing a thread
  // renew the same view and compare revisions independently.
  function open(data: EventsSocketData, thread: string) {
    const owner = data.userId
    let watch = owners.get(owner)
    if (!watch) {
      // Leave space in the gateway's 32 SSH slots for the four concurrent
      // history operations and connections still shutting down.
      if (owners.size >= 24) return null
      const created: Watch = {
        views: new Map(),
        online: false,
        socket: {
          data,
          send: (frame) => changedThread(frame, created),
          close: () => remove(owner, created),
        },
      }
      owners.set(owner, created)
      hub.attach(created.socket, owner)
      if (owners.get(owner) !== created) return null
      watch = created
    }
    const time = now()
    for (const [id, existing] of watch.views)
      if (existing.expires <= time) watch.views.delete(id)
    let view = watch.views.get(thread)
    if (!view) {
      if (watch.views.size >= 8) return null
      view = { key: crypto.randomUUID(), expires: 0, revision: null }
      watch.views.set(thread, view)
    }
    view.expires = time + lease
    return view.key
  }

  function pulse(owner: string, key: string) {
    const watch = owners.get(owner)
    if (watch) {
      for (const [thread, view] of watch.views) {
        if (view.key !== key || view.expires <= now()) continue
        if (!eligible(thread)) {
          watch.views.delete(thread)
          if (!watch.views.size) remove(owner, watch)
          return "expired"
        }
        view.expires = now() + lease
        if (!watch.online) return "offline"
        // Collapse every burst since the last heartbeat into a single read.
        view.revision ??= crypto.randomUUID()
        return view.revision
      }
    }
    return "expired"
  }

  function sweep(active: (owner: string) => boolean) {
    for (const [owner, watch] of owners) {
      for (const [thread, view] of watch.views)
        if (view.expires <= now()) watch.views.delete(thread)
      if (!watch.views.size || !active(owner)) remove(owner, watch)
    }
  }

  return { open, pulse, sweep }
}
