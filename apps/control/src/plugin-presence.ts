type Edge = "user.online" | "user.offline"

export function createPresenceTracker(graceMs = 60_000) {
  const accounts = new Map<
    string,
    {
      sockets: Set<object>
      timer?: ReturnType<typeof setTimeout>
    }
  >()

  function snapshot(userId: string) {
    const state = accounts.get(userId)
    return { online: !!state, connections: state?.sockets.size ?? 0, graceMs }
  }

  function update(
    userId: string,
    socket: object,
    open: boolean,
    emit: (event: Edge) => void,
  ) {
    const state = accounts.get(userId)
    if (open) {
      if (!state) {
        accounts.set(userId, { sockets: new Set([socket]) })
        emit("user.online")
      } else {
        clearTimeout(state.timer)
        state.timer = undefined
        state.sockets.add(socket)
      }
      return
    }
    if (!state?.sockets.delete(socket) || state.sockets.size) return
    const timer = setTimeout(() => {
      if (state.timer !== timer || state.sockets.size) return
      accounts.delete(userId)
      emit("user.offline")
    }, graceMs)
    timer.unref()
    state.timer = timer
  }
  return { snapshot, update }
}

const tracker = createPresenceTracker()
export function pluginPresence(userId: string) {
  return tracker.snapshot(userId)
}
export const updatePluginPresence = tracker.update
