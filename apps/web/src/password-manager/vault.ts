import {
  aes,
  approvalMessage,
  bytes,
  decode,
  ec,
  encode,
  maxBox,
  pack,
  recordMessage,
  seal,
  signParams,
  siteOrigin,
  unseal,
  utf8,
  validPair,
  type Manager,
  type Pair,
  type RecordEnvelope,
  type Ticket,
} from "../../../control/src/password-manager/protocol"

export type Entry = Pair & { origin: string }
export type Unlocked = {
  owner: string
  entries: Entry[]
  key: CryptoKey
  signing: CryptoKey
  privatePart: string
  record: RecordEnvelope
}

export async function api<T>(
  action: string,
  data?: object,
  signal?: AbortSignal,
): Promise<T> {
  const res = await fetch("/api/passwords/" + action, {
    method: data ? "POST" : "GET",
    cache: "no-store",
    redirect: "error",
    mode: "same-origin",
    signal,
    headers: {
      "x-open-bot-passwords": "1",
      ...(data ? { "content-type": "application/json" } : {}),
    },
    body: data ? JSON.stringify(data) : undefined,
  })
  if (!res.ok) throw new Error("Request unavailable")
  return res.json()
}
export async function loadVault(owner: string, signal: AbortSignal) {
  const result = await api<{ owner: string; record: RecordEnvelope | null }>(
    "vault",
    undefined,
    signal,
  )
  if (result.owner !== owner) throw new Error()
  return result.record
}

async function derive(master: string, salt: string) {
  const material = await crypto.subtle.importKey(
    "raw",
    utf8(master),
    "PBKDF2",
    false,
    ["deriveKey"],
  )
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", hash: "SHA-256", salt: decode(salt), iterations: 600000 },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  )
}
function context(owner: string, record: RecordEnvelope) {
  return JSON.stringify([
    "open-bot-passwords-v1",
    owner,
    record.revision,
    record.salt,
    record.verifyKey,
  ])
}
async function sign(key: CryptoKey, message: Uint8Array<ArrayBuffer>) {
  return encode(await crypto.subtle.sign(signParams, key, message))
}

export async function unlock(
  owner: string,
  master: string,
  record: RecordEnvelope,
): Promise<Unlocked> {
  const key = await derive(master, record.salt)
  const { entries, privatePart } = await unseal(
    key,
    context(owner, record),
    record.box,
  )
  if (
    !Array.isArray(entries) ||
    !entries.every(
      (e: Entry) => validPair(e) && siteOrigin(e.origin) === e.origin,
    )
  )
    throw new Error()
  const signing = await crypto.subtle.importKey(
    "pkcs8",
    decode(privatePart),
    ec,
    false,
    ["sign"],
  )
  return { entries, owner, key, signing, privatePart, record }
}

export async function prepareSave(
  owner: string,
  entries: Entry[],
  prior: Unlocked | null,
  master?: string,
) {
  if (
    !entries.every(
      (e: Entry) => validPair(e) && siteOrigin(e.origin) === e.origin,
    ) ||
    entries.length > 500
  )
    throw new Error()
  let state = prior
  // Rotation replaces signing authority too. A tab with the previous key
  // cannot authorize operations against the updated vault.
  if (master !== undefined) {
    if (master.trim().length < 12 || master.length > 1024) throw new Error()
    const salt = encode(bytes(16))
    const key = await derive(master, salt)
    const pair = await crypto.subtle.generateKey(ec, true, ["sign", "verify"])
    const privatePart = encode(
      await crypto.subtle.exportKey("pkcs8", pair.privateKey),
    )
    const verifyKey = encode(
      await crypto.subtle.exportKey("spki", pair.publicKey),
    )
    state = {
      owner,
      entries,
      privatePart,
      key,
      signing: pair.privateKey,
      record: { verifyKey, salt, revision: "", box: "" },
    }
  }
  if (!state || state.owner !== owner) throw new Error()
  const next = { ...state.record, revision: crypto.randomUUID() }
  next.box = await seal(state.key, context(owner, next), {
    privatePart: state.privatePart,
    entries,
  })
  if (next.box.length > maxBox) throw new Error()
  const previous = prior?.record.revision ?? null
  const proof = await sign(
    prior?.signing ?? state.signing,
    recordMessage(owner, previous, next),
  )
  return {
    payload: { previous, next, proof },
    vault: { ...state, entries, record: next },
  }
}
function target(ticket: Ticket, vault: Unlocked) {
  if (ticket.expiresAt <= Date.now()) throw new Error()
  return {
    id: ticket.id,
    sessionId: ticket.sessionId,
    revision: vault.record.revision,
  }
}
export async function prepareSend(
  vault: Unlocked,
  ticket: Ticket,
  entry: Entry,
) {
  if (
    !validPair(entry) ||
    entry.origin !== ticket.origin ||
    siteOrigin(entry.origin) !== ticket.origin
  )
    throw new Error()
  const { wrapped, box } = await pack(ticket, entry)
  const proof = await sign(
    vault.signing,
    approvalMessage(
      vault.owner,
      ticket,
      vault.record.revision,
      "send",
      wrapped,
      box,
    ),
  )
  return { ...target(ticket, vault), wrapped, box, proof }
}

// The dashboard keeps the live-item key. Control sees a digest at registration
// and only the independent single-use upload token when the helper responds.
export async function prepareLink(
  vault: Unlocked,
  ticket: Ticket,
  manager: Manager,
  host: string,
) {
  const token = bytes(32)
  const digest = encode(await crypto.subtle.digest("SHA-256", token))
  const secret = bytes(32)
  const context = JSON.stringify([
    "live-v1",
    host,
    manager,
    ticket.origin,
    digest,
  ])
  const code = encode(
    utf8(
      JSON.stringify([
        host,
        manager,
        ticket.origin,
        encode(token),
        encode(secret),
      ]),
    ),
  )
  const proof = await sign(
    vault.signing,
    approvalMessage(
      vault.owner,
      ticket,
      vault.record.revision,
      "pair",
      manager,
      digest,
    ),
  )
  return {
    code,
    payload: { ...target(ticket, vault), manager, digest, proof },
    async open(box: string): Promise<Entry> {
      const entry: Entry = await unseal(await aes(secret), context, box)
      if (!validPair(entry) || entry.origin !== ticket.origin) throw new Error()
      return {
        origin: ticket.origin,
        username: entry.username,
        password: entry.password,
      }
    },
  }
}
