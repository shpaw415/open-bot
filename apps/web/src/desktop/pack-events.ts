// The hub sends account-wide pack metadata. Check the plugin's allowlist and
// the initiating window's current lease before releasing even table names.
// A burst shares one in-flight check. No permission survives its completion.
export function packEventFilter(
  pluginId: string,
  handle: string,
  request: typeof fetch = fetch,
) {
  let pending: Promise<Set<string>> | undefined
  let waiting = 0
  const key = (packId: string, dbId: string) => JSON.stringify([packId, dbId])
  async function allowed() {
    const response = await request("/api/pack-db", {
      headers: {
        "x-open-bot-plugin-id": pluginId,
        "x-open-bot-desktop-handle": handle,
      },
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    })
    if (!response.ok) throw Error("Pack database unavailable")
    const { databases } = (await response.json()) as {
      databases: Array<{ packId: string; dbId: string }>
    }
    return new Set(databases.map((item) => key(item.packId, item.dbId)))
  }
  return async (packId: string, dbId: string) => {
    if (waiting >= 256) return false
    waiting++
    try {
      pending ??= allowed().finally(() => { pending = undefined })
      return (await pending).has(key(packId, dbId))
    } catch {
      return false
    } finally {
      waiting--
    }
  }
}
