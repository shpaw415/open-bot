const HOME = "/home/agent/"

function sensitiveBase(base: string): boolean {
  const name = base.toLowerCase()
  if (name === ".env" || name.startsWith(".env.")) return true
  if (name === "auth.json" || name.endsWith("-auth.json")) return true
  if (name === ".npmrc" || name === ".netrc" || name === ".pypirc") return true
  if (/^id_(rsa|ed25519|ecdsa|dsa)(\.pub)?$/.test(name)) return true
  if (/\.(pem|key|p12|pfx)$/.test(name)) return true
  return false
}

// Validate after URL decoding. Stored source paths and canonical paths from
// the desktop are already decoded and must never be decoded a second time.
export function desktopPath(path: string): string | null {
  if (
    !path ||
    path.length > 4096 ||
    path.includes("\\") ||
    path.includes("?") ||
    path.includes("#") ||
    // biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control chars is intentional
    /[\u0000-\u001f\u007f]/.test(path)
  ) {
    return null
  }
  if (!path.startsWith(HOME)) return null
  const rest = path.slice(HOME.length)
  if (!rest) return null
  const segments = rest.split("/")
  if (segments.some((seg) => seg === "" || seg === "." || seg === ".."))
    return null
  if (segments.includes(".ssh") || segments.includes(".open-bot")) return null
  if (segments.includes(".openviking")) return null
  if (segments[0] === ".config" && segments[1] === "open-bot") return null
  const base = segments[segments.length - 1] ?? ""
  if (!base || sensitiveBase(base)) return null
  return path
}

export function decodeDesktopPath(raw: string): string | null {
  let path = raw.trim()
  if (!path || path.includes("\0") || path.includes("\\")) return null
  if (path.startsWith("file://")) {
    try {
      const url = new URL(path)
      if (url.protocol !== "file:") return null
      if (url.hostname && url.hostname !== "localhost") return null
      path = decodeURIComponent(url.pathname)
    } catch {
      return null
    }
  } else {
    if (path.includes("?") || path.includes("#")) return null
    try {
      path = decodeURIComponent(path)
    } catch {
      return null
    }
  }
  return path
}

export function workspaceMediaPath(raw: string, ext: RegExp): string | null {
  const path = decodeDesktopPath(raw)
  if (!path?.startsWith("/home/agent/workspace/") || !ext.test(path))
    return null
  return desktopPath(path)
}
