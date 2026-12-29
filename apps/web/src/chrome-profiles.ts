import { useCallback, useEffect, useRef, useState } from "react"
import { api, clientId } from "./api"

export type ChromeProfile = {
  id: string
  label: string
  state: "ready" | "pending" | "review" | "unavailable" | "deleting"
  revision: number
  inUse?: string
  bindings?: string[]
  checkedAt?: number
}
export type ChromeProfiles = {
  enabled: boolean
  sessionId: string
  generation: number
  selected: string
  profiles: ChromeProfile[]
  empty?: boolean
  blocked?: boolean
  path?: string
  login?: { id: string; expiresAt: number; profileId?: string }
}
export type ChromeAction =
  | "create"
  | "switch"
  | "check"
  | "release"
  | "delete"
  | "rename"

export const chromeProfilesUrl = "/api/desktop/chrome-profiles"

// Keep the exact token and optional login checks. Never allow a second
// token or an arbitrary query string through the epoch extension.
export function viewerPathMatches(
  path: string | undefined,
  root: string,
  login?: string,
): path is string {
  const base = `desktop/view/websockify?token=${root}${login ? `&login=${login}` : ""}`
  return (
    !!path &&
    /^[\w-]{1,128}$/.test(root) &&
    (!login || /^[\w-]{1,128}$/.test(login)) &&
    (path === base ||
      (path.startsWith(base) &&
        /^&epoch=[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(
          path.slice(base.length),
        )))
  )
}

export function suggestedLabel(data: ChromeProfiles, en: boolean) {
  const names = new Set(data.profiles.map((p) => p.label.toLowerCase()))
  const prefix = en ? "Profile " : "Profil "
  let index = 1
  while (names.has((prefix + index).toLowerCase())) index++
  return prefix + index
}

export function labelAllowed(data: ChromeProfiles, name: string, id?: string) {
  const label = name.normalize("NFKC").trim().toLowerCase()
  return (
    !!label &&
    label.length <= 40 &&
    !/[\p{Cc}\p{Bidi_Control}]/u.test(name) &&
    !["default", "par défaut"].includes(label) &&
    !data.profiles.some(
      (p) =>
        p.id !== id && p.label.normalize("NFKC").trim().toLowerCase() === label,
    )
  )
}

export function profileChoice(data: ChromeProfiles, id: string, label: string) {
  const profile = data.profiles.find((p) => p.id === id)
  if (
    id === "create"
      ? !labelAllowed(data, label)
      : id !== "default" &&
        (!profile ||
          profile.state !== "ready" ||
          (profile.inUse && profile.inUse !== data.sessionId))
  )
    return
  return {
    profileId: id,
    profileGeneration: data.generation,
    ...(profile && { profileRevision: profile.revision }),
    ...(id === "create" && { profileLabel: label.trim() }),
  }
}

export function useChromeProfiles(root: string, poll = false) {
  const [snapshot, setSnapshot] = useState<{
    root: string
    data?: ChromeProfiles
    error?: boolean
  }>()
  const sequence = useRef(0)
  const update = useCallback(
    async (body?: {
      action: ChromeAction
      generation: number
      skipConfirmation?: boolean
      id?: string
      revision?: number
      label?: string
    }) => {
      if (!root) return
      const ticket = ++sequence.current
      try {
        const data = await api<ChromeProfiles>(
          body
            ? chromeProfilesUrl
            : `${chromeProfilesUrl}?sessionId=${encodeURIComponent(root)}`,
          {
            cache: "no-store",
            mode: "same-origin",
            redirect: "error",
            signal: AbortSignal.timeout(body ? 60000 : 12000),
            ...(body && {
              method: "POST",
              headers: { "x-open-bot-chrome-profiles": "1" },
              body: JSON.stringify({
                ...body,
                sessionId: root,
                operationId: clientId(),
              }),
            }),
          },
        )
        if (
          data.enabled !== false &&
          (!data.enabled ||
            data.sessionId !== root ||
            !Array.isArray(data.profiles) ||
            !Number.isSafeInteger(data.generation) ||
            (data.path && !viewerPathMatches(data.path, root)))
        )
          throw Error("Invalid profile response")
        if (sequence.current !== ticket) return
        setSnapshot({ root, data })
        return data
      } catch (error) {
        if (sequence.current === ticket && !body)
          setSnapshot({ root, error: true })
        if (body) throw error
      }
    },
    [root],
  )
  const enabled = snapshot?.root === root ? snapshot?.data?.enabled : undefined
  useEffect(() => {
    if (!root) return
    void update()
    return () => {
      ++sequence.current
    }
  }, [root, update])
  useEffect(() => {
    if (!root || !poll || enabled === false) return
    const refresh = () => {
      if (!document.hidden) void update()
    }
    const timer = setInterval(refresh, 15000)
    window.addEventListener("focus", refresh)
    document.addEventListener("visibilitychange", refresh)
    return () => {
      clearInterval(timer)
      window.removeEventListener("focus", refresh)
      document.removeEventListener("visibilitychange", refresh)
    }
  }, [root, poll, update, enabled])
  return {
    data: snapshot?.root === root ? snapshot?.data : undefined,
    error: snapshot?.root === root && snapshot?.error,
    update,
  }
}
