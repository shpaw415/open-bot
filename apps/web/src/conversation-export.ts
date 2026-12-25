import { useEffect, useRef, useState } from "react"

export function useConversationExport(
  account: string,
  fr: boolean,
  setError: (message: string) => void,
) {
  const [exporting, setExporting] = useState(false)
  const pending = useRef<AbortController | null>(null)
  // biome-ignore lint/correctness/useExhaustiveDependencies: Cancel downloads when the signed-in account changes.
  useEffect(() => {
    setExporting(false)
    return () => {
      pending.current?.abort()
      pending.current = null
    }
  }, [account])

  async function downloadConversation(id: string) {
    if (pending.current) return
    const controller = new AbortController()
    pending.current = controller
    setExporting(true)
    setError("")
    try {
      const response = await fetch(
        `/api/opencode/session/${encodeURIComponent(id)}/export`,
        { signal: controller.signal, cache: "no-store" },
      )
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
        link.download = `conversation-${id}.json`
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
    downloadConversation,
    exporting,
    label: fr ? "Exporter la conversation" : "Export conversation",
    hint: fr
      ? "Fichier JSON avec les résultats des outils. Vérifiez-le avant de le partager."
      : "JSON includes tool results. Review before sharing.",
  }
}
