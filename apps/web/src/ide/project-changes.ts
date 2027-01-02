import { useEffect, useRef } from "react"
import type { EventStream } from "../hooks"

// A null set is a coarse invalidation. Both the Docker watcher and the
// native editor event stream can report changes faster than the IDE reads.
export function useProjectChanges(
  root: string,
  subscribe: EventStream["subscribe"] | undefined,
  refresh: (paths: Set<string> | null, signal: AbortSignal) => Promise<void>,
) {
  const latest = useRef(refresh)
  latest.current = refresh
  useEffect(() => {
    if (!subscribe) return
    const lifetime = new AbortController()
    let paths: Set<string> | null = new Set()
    let chars = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    let running = false
    function schedule() {
      if (lifetime.signal.aborted || running || timer || paths?.size === 0)
        return
      timer = setTimeout(async () => {
        timer = undefined
        running = true
        const batch = paths
        paths = new Set()
        chars = 0
        try {
          await latest.current(batch, lifetime.signal)
        } finally {
          running = false
          schedule()
        }
      }, 350)
    }
    function add(file: unknown) {
      // Removing or replacing a checkout can invalidate the directory itself.
      if (file === root) {
        paths = null
        return
      }
      if (
        !paths ||
        typeof file !== "string" ||
        !file.startsWith(`${root}/`) ||
        paths.has(file)
      )
        return
      chars += file.length
      if (paths.size === 256 || chars > 32 * 1024) paths = null
      else paths.add(file)
    }
    const unsubscribe = subscribe(({ type, properties }) => {
      const props = properties as
        | { files?: unknown; file?: unknown; refresh?: unknown }
        | undefined
      if (type === "project.files") {
        if (props?.refresh === true) paths = null
        else if (Array.isArray(props?.files)) {
          for (const file of props.files) {
            add(file)
            if (!paths) break
          }
        }
      } else if (type === "file.watcher.updated" || type === "file.edited")
        add(props?.file)
      else return
      schedule()
    })
    return () => {
      lifetime.abort()
      clearTimeout(timer)
      unsubscribe()
    }
  }, [root, subscribe])
}
