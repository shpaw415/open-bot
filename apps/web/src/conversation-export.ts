import { useLayoutEffect, useRef, useState } from "react"
import {
  DIAGNOSTICS,
  EXPORT_HEADER,
  TRANSCRIPT,
} from "../../../packages/message-sync/export"

export function useConversationExport(
  account: string,
  activeThread: string,
  fr: boolean,
  setError: (message: string) => void,
) {
  const [exporting, setExporting] = useState(false)
  const [target, setTarget] = useState<{ id: string; title: string } | null>(
    null,
  )
  const [diagnostics, setDiagnostics] = useState(false)
  const pending = useRef<AbortController | null>(null)
  // biome-ignore lint/correctness/useExhaustiveDependencies: Consent belongs to one account and one selected thread.
  useLayoutEffect(() => {
    setTarget(null)
    setDiagnostics(false)
    setExporting(false)
    return () => {
      pending.current?.abort()
      pending.current = null
    }
  }, [account, activeThread])

  async function downloadConversation() {
    if (!target || pending.current) return
    const { id } = target
    const mode = diagnostics ? DIAGNOSTICS : TRANSCRIPT
    setTarget(null)
    const controller = new AbortController()
    pending.current = controller
    setExporting(true)
    setError("")
    try {
      const response = await fetch(
        `/api/opencode/session/${encodeURIComponent(id)}/export`,
        {
          signal: controller.signal,
          cache: "no-store",
          redirect: "error",
          headers: { [EXPORT_HEADER]: mode },
        },
      )
      if (controller.signal.aborted) return
      if (response.ok && response.headers.get(EXPORT_HEADER) !== mode) {
        void response.body?.cancel().catch(() => {})
        setError(
          fr
            ? "Export annulé. Le serveur doit confirmer les données incluses. Vérifiez que l’instance est à jour."
            : "Export cancelled. The server could not confirm what was included. Check that the instance is up to date.",
        )
        return
      }
      if (
        !response.ok ||
        !response.headers
          .get("content-disposition")
          ?.startsWith("attachment") ||
        !response.headers.get("content-type")?.startsWith("application/json")
      )
        throw new Error("Invalid conversation download")

      // Leave large transcripts as bytes instead of parsing them into UI state.
      const file = await response.blob()
      if (controller.signal.aborted) return
      const link = document.createElement("a")
      const url = URL.createObjectURL(file)
      try {
        link.href = url
        link.download = `conversation-${id}${diagnostics ? "-diagnostics" : ""}.json`
        document.body.appendChild(link)
        link.click()
      } finally {
        link.remove()
        setTimeout(() => URL.revokeObjectURL(url), 1000)
      }
    } catch {
      if (!controller.signal.aborted)
        setError(
          fr
            ? "Impossible d’exporter la conversation. Réessayez."
            : "Couldn’t export the conversation. Please try again.",
        )
    } finally {
      if (pending.current === controller) {
        pending.current = null
        setExporting(false)
      }
    }
  }

  return {
    choose(id: string, title: string) {
      setDiagnostics(false)
      setTarget({ id, title })
    },
    close: () => setTarget(null),
    target,
    diagnostics,
    setDiagnostics,
    downloadConversation,
    exporting,
    label: fr ? "Exporter la conversation" : "Export conversation",
    hint: fr
      ? "Messages au format JSON. Les résultats des outils sont facultatifs."
      : "Messages as JSON. Tool results are optional.",
  }
}
