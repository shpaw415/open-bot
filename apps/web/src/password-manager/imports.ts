import {
  siteOrigin,
  validPair,
} from "../../../control/src/password-manager/protocol"
import type { Entry } from "./vault"

// Keep only fields used by a website login. Never send a source file to control.
export const importLimit = 4 * 1024 * 1024

function* csv(text: string, siteList = false) {
  let row: string[] = [],
    value = "",
    quoted = false,
    closed = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!
    if (quoted) {
      if (c !== '"') value += c
      else if (text[i + 1] === '"') {
        value += '"'
        i++
      } else {
        quoted = false
        closed = true
      }
    } else if (c === "," || c === "\r" || c === "\n") {
      if (row.length > 100) throw new Error()
      row.push(value)
      // Some Bitwarden exporters simply join URLs with commas. After an
      // unquoted path, query or fragment the rest can be part of that URL.
      // Only a bare origin or an explicitly quoted URI has a clear boundary.
      if (siteList && !closed && !/^https?:\/\/[^/?#@]+$/i.test(value)) {
        yield row
        return
      }
      value = ""
      closed = false
      if (c !== ",") {
        if (c === "\r" && text[i + 1] === "\n") i++
        yield row
        row = []
      }
    } else if (closed) throw new Error()
    else if (c === '"') {
      if (value) throw new Error()
      quoted = true
    } else value += c
  }
  if (quoted) throw new Error()
  if (row.length || value || closed) yield [...row, value]
}
export function readLogins(input: string) {
  if (!input || input.length > importLimit) throw new Error()
  const text = input.replace(/^\ufeff/, "")
  const rows: Entry[] = []
  const add = (urls: unknown[], username: unknown, password: unknown) => {
    const item = { username, password }
    if (!validPair(item)) return
    const seen = new Set<string>()
    for (const url of urls) {
      const origin = siteOrigin(url, true)
      if (!origin || seen.has(origin)) continue
      seen.add(origin)
      if (rows.length >= 5000) throw new Error()
      rows.push({ origin, ...item })
    }
  }
  if (text.trimStart().startsWith("{")) {
    const data = JSON.parse(text)
    if (data?.encrypted || !Array.isArray(data?.items)) throw new Error()
    for (const item of data.items) {
      if (
        item?.type !== 1 ||
        item.deletedDate ||
        item.archivedDate ||
        !Array.isArray(item.login?.uris)
      )
        continue
      const login = item.login
      // Respect Bitwarden's "Never" match option.
      const urls = []
      for (const row of login.uris) if (row?.match !== 5) urls.push(row?.uri)
      add(urls, login.username, login.password)
    }
  } else {
    const lines = csv(text)
    const header = lines
      .next()
      .value?.map((s: string) => s.trim().toLowerCase()) as string[] | undefined
    if (!header || new Set(header).size !== header.length) throw new Error()
    const bw = header.includes("login_uri")
    const names = bw
      ? ["login_uri", "login_username", "login_password"]
      : ["url", "username", "password"]
    const [url, user, pass] = names.map((k) => header.indexOf(k))
    if (url < 0 || user < 0 || pass < 0) throw new Error()
    for (const row of lines) {
      if (
        row.length !== header.length ||
        row[header.indexOf("archived")]?.toLowerCase() === "true" ||
        row[header.indexOf("archiveddate")]
      )
        continue
      if (
        bw &&
        header.includes("type") &&
        row[header.indexOf("type")] !== "login"
      )
        continue
      if (!bw) {
        add([row[url]], row[user], row[pass])
        continue
      }
      // Bitwarden encodes login_uri as its own CSV row. A quoted URI may
      // itself include commas, so splitting the string would invent sites.
      const field = row[url]!
      if (/[\r\n]/.test(field)) throw new Error()
      const nested = csv(field, true)
      const first = nested.next()
      if (!first.done) add(first.value, row[user], row[pass])
    }
  }
  if (!rows.length) throw new Error()
  return rows
}
