// Web Crypto only. Shared by the dashboard, control and the bundled desktop CLI.
export type Pair = { username: string; password: string }
export type Manager = "bitwarden" | "1password"
export type RecordEnvelope = {
  revision: string
  salt: string
  verifyKey: string
  box: string
}
export type Ticket = {
  id: string
  sessionId: string
  origin: string
  recipient: string
  expiresAt: number
}
export type Payload = { wrapped: string; box: string }
export const waitMs = 240_000
export const maxBox = 720_000
export const utf8 = (text: string) => new TextEncoder().encode(text)
export const signParams = { name: "ECDSA", hash: "SHA-256" }
export const ec = { name: "ECDSA", namedCurve: "P-256" }
export const rsa = { name: "RSA-OAEP", hash: "SHA-256" }
export const bytes = (n: number) => crypto.getRandomValues(new Uint8Array(n))

export function encode(value: ArrayBuffer | Uint8Array) {
  const raw = new Uint8Array(value)
  let s = ""
  for (let i = 0; i < raw.length; i += 16384)
    s += String.fromCharCode(...raw.subarray(i, i + 16384))
  return btoa(s).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")
}
export function decode(value: string) {
  return Uint8Array.from(
    atob(value.replaceAll("-", "+").replaceAll("_", "/")),
    (c) => c.charCodeAt(0),
  )
}
export function encoded(
  value: unknown,
  min: number,
  max = min,
): value is string {
  if (
    typeof value !== "string" ||
    value.length < min ||
    value.length > max ||
    !/^[a-zA-Z0-9_-]+$/.test(value) ||
    value.length % 4 === 1
  )
    return false
  return encode(decode(value)) === value
}

export function siteOrigin(input: unknown, fromItem = false) {
  if (
    typeof input !== "string" ||
    input.length > 4096 ||
    /[\s\\\p{Cc}]/u.test(input) ||
    !/^https:\/\//i.test(input)
  )
    return null
  try {
    const url = new URL(input)
    if (
      url.username ||
      url.password ||
      url.hostname.endsWith(".") ||
      url.hostname.includes(",") ||
      url.origin.length > 300 ||
      !url.hostname.includes(".") ||
      input[8] === "/" ||
      (!fromItem && !/^https:\/\/[^/?#@]+\/?$/i.test(input))
    )
      return null
    return url.origin
  } catch {
    return null
  }
}
export function validPair(value: unknown): value is Pair {
  const p = value as Pair
  return (
    !!p &&
    typeof p.username === "string" &&
    p.username.trim().length > 0 &&
    p.username.length <= 512 &&
    !/[\p{Cc}\p{Bidi_Control}]/u.test(p.username) &&
    typeof p.password === "string" &&
    p.password.length > 0 &&
    p.password.length <= 4096
  )
}

export function recordMessage(
  owner: string,
  previous: string | null,
  next: RecordEnvelope,
) {
  return utf8(
    JSON.stringify([
      "vault-v1",
      owner,
      previous,
      next.revision,
      next.salt,
      next.verifyKey,
      next.box,
    ]),
  )
}
export function approvalMessage(
  owner: string,
  ticket: Ticket,
  revision: string,
  action: "send" | "pair",
  value: string,
  extra: string,
) {
  return utf8(
    JSON.stringify([
      "approve-v1",
      owner,
      ticket.id,
      ticket.origin,
      ticket.sessionId,
      ticket.recipient,
      ticket.expiresAt,
      revision,
      action,
      value,
      extra,
    ]),
  )
}

export async function aes(raw: Uint8Array<ArrayBuffer>) {
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, [
    "encrypt",
    "decrypt",
  ])
}
export async function seal(key: CryptoKey, context: string, value: unknown) {
  const iv = bytes(12)
  const cipher = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: utf8(context) },
    key,
    utf8(JSON.stringify(value)),
  )
  const data = new Uint8Array(12 + cipher.byteLength)
  data.set(iv)
  data.set(new Uint8Array(cipher), 12)
  return encode(data)
}
export async function unseal(key: CryptoKey, context: string, box: string) {
  const raw = decode(box)
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: raw.subarray(0, 12), additionalData: utf8(context) },
    key,
    raw.subarray(12),
  )
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(plain))
}
export function recipientKey(recipient: string) {
  return crypto.subtle.importKey("spki", decode(recipient), rsa, false, [
    "encrypt",
  ])
}
const channel = (ticket: Ticket) =>
  JSON.stringify([
    "delivery-v1",
    ticket.id,
    ticket.sessionId,
    ticket.origin,
    ticket.recipient,
  ])
export async function pack(ticket: Ticket, value: Pair): Promise<Payload> {
  const key = bytes(32)
  const wrapped = encode(
    await crypto.subtle.encrypt(rsa, await recipientKey(ticket.recipient), key),
  )
  const box = await seal(await aes(key), channel(ticket), {
    username: value.username,
    password: value.password,
  })
  return { wrapped, box }
}
export async function unpack(
  privateKey: CryptoKey,
  ticket: Ticket,
  payload: Payload,
): Promise<Pair> {
  const raw = await crypto.subtle.decrypt(
    rsa,
    privateKey,
    decode(payload.wrapped),
  )
  const pair: unknown = await unseal(
    await aes(new Uint8Array(raw)),
    channel(ticket),
    payload.box,
  )
  if (!validPair(pair)) throw new Error("Invalid delivery")
  return { username: pair.username, password: pair.password }
}
