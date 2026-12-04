import {
  createHash,
  createPublicKey,
  verify as cryptoVerify,
  type KeyObject,
  randomBytes,
  timingSafeEqual,
  X509Certificate,
} from "node:crypto"

// Minimal WebAuthn relying-party implementation for passkeys used as a
// second factor: registration with attestation "none" (packed accepted,
// signature-checked) and assertion verification for ES256 / EdDSA /
// RS256. Zero dependencies — CBOR decoding and COSE handling included —
// matching the control plane's no-external-deps rule. The browser side
// (apps/web/src/webauthn.ts) speaks the JSON shapes defined here.

export function b64urlEncode(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url")
}

export function b64urlDecode(value: string): Buffer | null {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]*={0,2}$/.test(value)) {
    return null
  }
  try {
    return Buffer.from(value, "base64url")
  } catch {
    return null
  }
}

export function newChallenge(): string {
  return b64urlEncode(randomBytes(32))
}

export type CredentialJson = {
  id?: unknown
  rawId?: unknown
  type?: unknown
  response?: Record<string, unknown>
  transports?: unknown
}

// --- CBOR (decode only; maps come back as Map to preserve int keys) ---

export class CborReader {
  pos = 0
  constructor(private bytes: Buffer) {}

  read(): unknown {
    const first = this.byte()
    const major = first >> 5
    const info = first & 0x1f
    switch (major) {
      case 0:
        return this.argument(info)
      case 1:
        return -1 - this.argument(info)
      case 2: {
        const length = this.argument(info)
        const out = this.bytes.subarray(this.pos, this.pos + length)
        this.pos += length
        return out
      }
      case 3: {
        const length = this.argument(info)
        const out = this.bytes.toString("utf8", this.pos, this.pos + length)
        this.pos += length
        return out
      }
      case 4: {
        const length = this.argument(info)
        return Array.from({ length }, () => this.read())
      }
      case 5: {
        const length = this.argument(info)
        const map = new Map<unknown, unknown>()
        for (let i = 0; i < length; i++) map.set(this.read(), this.read())
        return map
      }
      case 7: {
        if (info === 20) return false
        if (info === 21) return true
        if (info === 22) return null
        if (info === 25) {
          const value = this.bytes.readUInt16BE(this.pos)
          this.pos += 2
          return value
        }
        if (info === 26) {
          const value = this.bytes.readFloatBE(this.pos)
          this.pos += 4
          return value
        }
        if (info === 27) {
          const value = this.bytes.readDoubleBE(this.pos)
          this.pos += 8
          return value
        }
        throw new Error("unsupported CBOR simple value")
      }
      default:
        throw new Error("unsupported CBOR tag")
    }
  }

  private byte(): number {
    const value = this.bytes[this.pos]
    if (value === undefined) throw new Error("truncated CBOR")
    this.pos += 1
    return value
  }

  private argument(info: number): number {
    if (info < 24) return info
    if (info === 24) return this.byte()
    if (info === 25) {
      const value = this.bytes.readUInt16BE(this.pos)
      this.pos += 2
      return value
    }
    if (info === 26) {
      const value = this.bytes.readUInt32BE(this.pos)
      this.pos += 4
      return value
    }
    if (info === 27) {
      const value = Number(this.bytes.readBigUInt64BE(this.pos))
      this.pos += 8
      return value
    }
    throw new Error("unsupported CBOR length")
  }
}

export function cborDecode(bytes: Buffer): unknown {
  return new CborReader(bytes).read()
}

// --- authenticator data ---

export type AuthData = {
  rpIdHash: Buffer
  userPresent: boolean
  userVerified: boolean
  backedUp: boolean
  counter: number
  credentialId: Buffer | null
  publicKeyCose: Buffer | null
}

export function parseAuthData(bytes: Buffer): AuthData {
  if (bytes.length < 37) throw new Error("authenticator data too short")
  const flags = bytes[32]
  const parsed: AuthData = {
    rpIdHash: bytes.subarray(0, 32),
    userPresent: (flags & 0x01) !== 0,
    userVerified: (flags & 0x04) !== 0,
    backedUp: (flags & 0x10) !== 0,
    counter: bytes.readUInt32BE(33),
    credentialId: null,
    publicKeyCose: null,
  }
  if (flags & 0x40) {
    // Attested credential data: AAGUID(16) | credIdLen(2) | credId | COSE.
    if (bytes.length < 55) throw new Error("attested data too short")
    const credIdLength = bytes.readUInt16BE(53)
    const credStart = 55
    const coseStart = credStart + credIdLength
    if (bytes.length <= coseStart) throw new Error("attested data truncated")
    parsed.credentialId = bytes.subarray(credStart, coseStart)
    const reader = new CborReader(bytes.subarray(coseStart))
    reader.read()
    parsed.publicKeyCose = bytes.subarray(coseStart, coseStart + reader.pos)
  }
  return parsed
}

// --- COSE public keys ---

export function coseKeyToKeyObject(cose: Buffer): {
  key: KeyObject
  alg: number
} {
  const map = cborDecode(cose)
  if (!(map instanceof Map)) throw new Error("invalid COSE key")
  const kty = map.get(1) as number
  const alg = (map.get(3) as number) ?? 0
  if (kty === 2) {
    // EC2 — only P-256 (crv 1) is issued for ES256.
    if (map.get(-1) !== 1) throw new Error("unsupported EC curve")
    const x = map.get(-2) as Buffer
    const y = map.get(-3) as Buffer
    if (!Buffer.isBuffer(x) || !Buffer.isBuffer(y)) {
      throw new Error("invalid EC key coordinates")
    }
    return {
      alg: alg || -7,
      key: createPublicKey({
        format: "jwk",
        key: {
          kty: "EC",
          crv: "P-256",
          x: b64urlEncode(x),
          y: b64urlEncode(y),
        },
      }),
    }
  }
  if (kty === 1) {
    // OKP — Ed25519 (crv 6).
    if (map.get(-1) !== 6) throw new Error("unsupported OKP curve")
    const x = map.get(-2) as Buffer
    if (!Buffer.isBuffer(x)) throw new Error("invalid OKP key")
    return {
      alg: alg || -8,
      key: createPublicKey({
        format: "jwk",
        key: { kty: "OKP", crv: "Ed25519", x: b64urlEncode(x) },
      }),
    }
  }
  if (kty === 3) {
    const n = map.get(-1) as Buffer
    const e = map.get(-2) as Buffer
    if (!Buffer.isBuffer(n) || !Buffer.isBuffer(e)) {
      throw new Error("invalid RSA key")
    }
    return {
      alg: alg || -257,
      key: createPublicKey({
        format: "jwk",
        key: { kty: "RSA", n: b64urlEncode(n), e: b64urlEncode(e) },
      }),
    }
  }
  throw new Error("unsupported COSE key type")
}

function verifySignature(
  key: KeyObject,
  alg: number,
  data: Buffer,
  signature: Buffer,
): boolean {
  try {
    if (alg === -8) return cryptoVerify(null, data, key, signature)
    // ES256 and RS256 authenticator signatures are ASN.1 DER / PKCS#1,
    // which are node's defaults for EC and RSA keys respectively.
    return cryptoVerify("sha256", data, key, signature)
  } catch {
    return false
  }
}

// --- ceremony plumbing ---

type ClientData = { type: string; challenge: string; origin: string }

function parseClientData(raw: Buffer): ClientData {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw.toString("utf8"))
  } catch {
    throw new Error("invalid client data")
  }
  const data = parsed as Partial<ClientData>
  if (
    typeof data.type !== "string" ||
    typeof data.challenge !== "string" ||
    typeof data.origin !== "string"
  ) {
    throw new Error("invalid client data")
  }
  return data as ClientData
}

function checkCeremony(
  clientDataRaw: Buffer,
  expectedType: string,
  expectedChallenge: string,
  expectedOrigins: string[],
  authData: AuthData,
  expectedRpId: string,
) {
  const clientData = parseClientData(clientDataRaw)
  if (clientData.type !== expectedType) throw new Error("wrong ceremony type")
  const expected = b64urlDecode(expectedChallenge)
  const given = b64urlDecode(clientData.challenge)
  if (
    !expected ||
    !given ||
    expected.length !== given.length ||
    !timingSafeEqual(expected, given)
  ) {
    throw new Error("challenge mismatch")
  }
  if (!expectedOrigins.includes(clientData.origin)) {
    throw new Error("origin mismatch")
  }
  const rpHash = createHash("sha256").update(expectedRpId).digest()
  if (!timingSafeEqual(rpHash, authData.rpIdHash)) {
    throw new Error("rpId mismatch")
  }
  if (!authData.userPresent) throw new Error("user presence required")
  if (!authData.userVerified) throw new Error("user verification required")
}

function responseBytes(credential: CredentialJson, field: string): Buffer {
  const value = credential.response?.[field]
  const decoded = typeof value === "string" ? b64urlDecode(value) : null
  if (!decoded) throw new Error(`missing ${field}`)
  return decoded
}

// --- options ---

export const WEBAUTHN_TIMEOUT_MS = 60_000

export function registrationOptions(args: {
  rpId: string
  rpName: string
  userId: string
  userName: string
  challenge: string
  excludeCredentialIds: string[]
}) {
  return {
    challenge: args.challenge,
    rp: { id: args.rpId, name: args.rpName },
    user: {
      id: b64urlEncode(Buffer.from(args.userId, "utf8")),
      name: args.userName,
      displayName: args.userName,
    },
    pubKeyCredParams: [
      { type: "public-key", alg: -7 },
      { type: "public-key", alg: -8 },
      { type: "public-key", alg: -257 },
    ],
    timeout: WEBAUTHN_TIMEOUT_MS,
    attestation: "none",
    excludeCredentials: args.excludeCredentialIds.map((id) => ({
      type: "public-key",
      id,
    })),
    authenticatorSelection: {
      residentKey: "discouraged",
      requireResidentKey: false,
      userVerification: "required",
    },
  }
}

export function authenticationOptions(args: {
  rpId: string
  challenge: string
  allow: { id: string; transports: string[] }[]
}) {
  return {
    challenge: args.challenge,
    rpId: args.rpId,
    timeout: WEBAUTHN_TIMEOUT_MS,
    userVerification: "required",
    allowCredentials: args.allow.map((cred) => ({
      type: "public-key",
      id: cred.id,
      ...(cred.transports.length ? { transports: cred.transports } : {}),
    })),
  }
}

// --- verification ---

export type VerifiedRegistration = {
  credentialId: string
  publicKey: string
  counter: number
  backedUp: boolean
  transports: string[]
}

export function verifyRegistration(args: {
  credential: CredentialJson
  expectedChallenge: string
  expectedOrigins: string[]
  expectedRpId: string
}): VerifiedRegistration {
  const clientDataRaw = responseBytes(args.credential, "clientDataJSON")
  const attestationRaw = responseBytes(args.credential, "attestationObject")
  const attestation = cborDecode(attestationRaw)
  if (!(attestation instanceof Map)) throw new Error("invalid attestation")
  const fmt = attestation.get("fmt")
  const authDataRaw = attestation.get("authData")
  const attStmt = attestation.get("attStmt")
  if (typeof fmt !== "string" || !Buffer.isBuffer(authDataRaw)) {
    throw new Error("invalid attestation")
  }
  const authData = parseAuthData(authDataRaw)
  checkCeremony(
    clientDataRaw,
    "webauthn.create",
    args.expectedChallenge,
    args.expectedOrigins,
    authData,
    args.expectedRpId,
  )
  if (!authData.credentialId || !authData.publicKeyCose) {
    throw new Error("no attested credential")
  }
  // The credential id the browser reports must be the attested one.
  const reportedId =
    typeof args.credential.id === "string"
      ? b64urlDecode(args.credential.id)
      : null
  if (!reportedId || !reportedId.equals(authData.credentialId)) {
    throw new Error("credential id mismatch")
  }
  const { key, alg } = coseKeyToKeyObject(authData.publicKeyCose)
  if (fmt === "none") {
    if (attStmt instanceof Map && attStmt.size > 0) {
      throw new Error("unexpected attestation statement")
    }
  } else if (fmt === "packed") {
    if (!(attStmt instanceof Map)) throw new Error("invalid attStmt")
    const sig = attStmt.get("sig")
    if (!Buffer.isBuffer(sig)) throw new Error("invalid attStmt signature")
    const signed = Buffer.concat([
      authDataRaw,
      createHash("sha256").update(clientDataRaw).digest(),
    ])
    const x5c = attStmt.get("x5c")
    if (Array.isArray(x5c) && Buffer.isBuffer(x5c[0])) {
      const certKey = new X509Certificate(x5c[0]).publicKey
      if (!verifySignature(certKey, alg, signed, sig)) {
        throw new Error("attestation signature invalid")
      }
    } else if (!verifySignature(key, alg, signed, sig)) {
      // Packed self-attestation: signed with the credential key itself.
      throw new Error("attestation signature invalid")
    }
  } else {
    throw new Error(`unsupported attestation format: ${fmt}`)
  }
  const transports = Array.isArray(args.credential.transports)
    ? args.credential.transports.filter(
        (item): item is string => typeof item === "string",
      )
    : []
  return {
    credentialId: b64urlEncode(authData.credentialId),
    publicKey: b64urlEncode(authData.publicKeyCose),
    counter: authData.counter,
    backedUp: authData.backedUp,
    transports,
  }
}

export function verifyAuthentication(args: {
  credential: CredentialJson
  expectedChallenge: string
  expectedOrigins: string[]
  expectedRpId: string
  storedPublicKey: string
  storedCounter: number
}): { counter: number; backedUp: boolean } {
  const clientDataRaw = responseBytes(args.credential, "clientDataJSON")
  const authDataRaw = responseBytes(args.credential, "authenticatorData")
  const signature = responseBytes(args.credential, "signature")
  const authData = parseAuthData(authDataRaw)
  checkCeremony(
    clientDataRaw,
    "webauthn.get",
    args.expectedChallenge,
    args.expectedOrigins,
    authData,
    args.expectedRpId,
  )
  const cose = b64urlDecode(args.storedPublicKey)
  if (!cose) throw new Error("stored credential key is corrupt")
  const { key, alg } = coseKeyToKeyObject(cose)
  const signed = Buffer.concat([
    authDataRaw,
    createHash("sha256").update(clientDataRaw).digest(),
  ])
  if (!verifySignature(key, alg, signed, signature)) {
    throw new Error("signature invalid")
  }
  // Clone detection: the counter must move forward, except authenticators
  // that never count (both sides 0 — common for platform passkeys).
  if (
    authData.counter <= args.storedCounter &&
    !(authData.counter === 0 && args.storedCounter === 0)
  ) {
    throw new Error("signature counter did not increase")
  }
  return { counter: authData.counter, backedUp: authData.backedUp }
}
