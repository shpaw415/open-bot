import Button from "@shpaw415/mui-lite/Button"
import IconButton from "@shpaw415/mui-lite/IconButton"
import { useState } from "react"
import { CloseIcon } from "./icons"
import Stack from "./stack"

type Props = {
  account: string
  sessionId: string
  replyId: string
  fr: boolean
  onTeach: (id: string) => void
}

export function TeachSuggestion({ account, sessionId, ...props }: Props) {
  const storageKey = `ob-teach-dismissed:${account}:${sessionId}`
  return <Suggestion key={storageKey} storageKey={storageKey} {...props} />
}

function Suggestion({
  storageKey,
  replyId,
  fr,
  onTeach,
}: Omit<Props, "account" | "sessionId"> & { storageKey: string }) {
  const [dismissed, setDismissed] = useState(() => {
    try {
      return sessionStorage.getItem(storageKey)
    } catch {
      return null
    }
  })
  if (!replyId || dismissed === replyId) return null

  function dismiss() {
    setDismissed(replyId)
    try {
      sessionStorage.setItem(storageKey, replyId)
    } catch {
      // The suggestion still closes when browser storage is unavailable.
    }
  }

  const label = fr
    ? "Masquer la suggestion d’automatisation"
    : "Dismiss automation suggestion"
  return (
    <Stack
      direction="row"
      spacing={0.5}
      alignItems="center"
      style={{ alignSelf: "center", flexShrink: 0, maxWidth: "100%" }}
    >
      <Button
        size="small"
        style={{ minWidth: 0, whiteSpace: "normal" }}
        onClick={() => onTeach(replyId)}
      >
        {fr
          ? "Demande répétée · Automatiser ?"
          : "Repeated request · Automate this?"}
      </Button>
      <IconButton
        size="small"
        aria-label={label}
        title={label}
        style={{ flexShrink: 0 }}
        onClick={dismiss}
      >
        <CloseIcon width={18} height={18} />
      </IconButton>
    </Stack>
  )
}
