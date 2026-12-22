import { useCallback, useEffect, useRef, useState } from "react"
import { useBridge } from "./index"

// One hook per window. Keep other threads' drafts in this frame's memory.
// Only non-sensitive UI fields belong in a window checkpoint.
export function useDraft<K extends string>(
  scope: string,
  initial: Record<K, string>,
  { checkpoint = false } = {},
) {
  const host = useBridge()
  const fields = useRef(initial).current
  type Draft = typeof fields
  const drafts = useRef(new Map<string, Draft>())
  const queue = useRef(Promise.resolve())
  const [, redraw] = useState(0)
  const value = drafts.current.get(scope) ?? fields
  const current = useRef(scope)
  current.current = scope
  const dirty = useCallback(() => {
    const changed = [...drafts.current.values()].some((d) =>
      Object.keys(fields).some((k) => fields[k as K] !== d[k as K]),
    )
    if (host?.supports("window.setDirty"))
      void host.window.setDirty(changed).catch(() => {})
  }, [host, fields])
  function edit(next: Draft) {
    if (current.current !== scope) return
    drafts.current.set(scope, next)
    redraw((n) => n + 1)
    dirty()
    if (checkpoint && host?.supports("window.save")) {
      const payload = next === fields ? null : { scope, fields: next }
      queue.current = queue.current
        .then(async () => {
          if (current.current === scope && drafts.current.get(scope) === next)
            await host.window.save(payload)
        })
        .catch(() => {})
    }
  }
  useEffect(() => {
    if (
      !checkpoint ||
      !host?.supports("window.restore") ||
      drafts.current.has(scope)
    )
      return
    let active = true
    void host.window
      .restore()
      .then((data) => {
        if (
          !active ||
          drafts.current.has(scope) ||
          !data ||
          typeof data !== "object" ||
          !("scope" in data) ||
          data.scope !== scope ||
          !("fields" in data)
        )
          return
        const values = data.fields
        if (!values || typeof values !== "object" || Array.isArray(values))
          return
        const clean = { ...fields }
        for (const k of Object.keys(fields) as K[]) {
          const v = (values as Record<string, unknown>)[k]
          if (typeof v !== "string") return
          clean[k] = v
        }
        drafts.current.set(scope, clean)
        redraw((n) => n + 1)
        dirty()
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [host, scope, fields, dirty, checkpoint])
  return {
    value,
    edit,
    resetIfUnchanged: () => {
      if (current.current !== scope || drafts.current.get(scope) !== value)
        return false
      edit(fields)
      return true
    },
  }
}

export function actionFailure(error: unknown) {
  const code = (error as { code?: string } | null)?.code
  if (code === "cancelled" || code === "dismissed") return "cancelled"
  if (
    code === "denied" ||
    code === "unconfirmed" ||
    code === "permission_denied"
  )
    return "denied"
  return "failed"
}
