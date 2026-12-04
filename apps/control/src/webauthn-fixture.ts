import {
  createHash,
  sign as cryptoSign,
  generateKeyPairSync,
  type KeyObject,
  randomBytes,
} from "node:crypto"
import { b64urlEncode } from "./webauthn"

// Test-only authenticator crafting: builds the exact byte shapes a real
// browser + authenticator would produce for an ES256 credential, signed
// with a fresh P-256 key. Used by webauthn.test.ts and two-factor.test.ts
// so verification runs against genuine signatures, not recorded blobs.

type CborValue =
  | number
  | string
  | Buffer
  | CborValue[]
  | Map<unknown, CborValue>

function cborHead(major: number, value: number): Buffer {
  if (value < 24) return Buffer.from([(major << 5) | value])
  if (value < 256) return Buffer.from([(major << 5) | 24, value])
  if (value < 65536) {
    const out = Buffer.alloc(3)
    out[0] = (major << 5) | 25
    out.writeUInt16BE(value, 1)
    return out
  }
  const out = Buffer.alloc(5)
  out[0] = (major << 5) | 26
  out.writeUInt32BE(value, 1)
  return out
}

export function cborEncode(value: CborValue): Buffer {
  if (typeof value === "number") {
    return value >= 0 ? cborHead(0, value) : cborHead(1, -1 - value)
  }
  if (typeof value === "string") {
    const bytes = Buffer.from(value, "utf8")
    return Buffer.concat([cborHead(3, bytes.length), bytes])
  }
  if (Buffer.isBuffer(value)) {
    return Buffer.concat([cborHead(2, value.length), value])
  }
  if (Array.isArray(value)) {
    return Buffer.concat([
      cborHead(4, value.length),
      ...value.map((item) => cborEncode(item)),
    ])
  }
  const parts = [cborHead(5, value.size)]
  for (const [key, item] of value) {
    parts.push(cborEncode(key as CborValue), cborEncode(item))
  }
  return Buffer.concat(parts)
}

export const FIXTURE_RP_ID = "dashboard.example.com"
export const FIXTURE_ORIGIN = "https://dashboard.example.com"

export type FixtureCredential = {
  privateKey: KeyObject
  credentialId: Buffer
  cosePublicKey: Buffer
}

export function makeFixtureCredential(): FixtureCredential {
  const { privateKey, publicKey } = generateKeyPairSync("ec", {
    namedCurve: "P-256",
  })
  const jwk = publicKey.export({ format: "jwk" }) as {
    x: string
    y: string
  }
  const cose = new Map<unknown, CborValue>([
    [1, 2],
    [3, -7],
    [-1, 1],
    [-2, Buffer.from(jwk.x, "base64url")],
    [-3, Buffer.from(jwk.y, "base64url")],
  ])
  return {
    privateKey,
    credentialId: randomBytes(32),
    cosePublicKey: cborEncode(cose),
  }
}

function authDataBytes(args: {
  rpId?: string
  counter: number
  userVerified?: boolean
  attested?: FixtureCredential
}): Buffer {
  const rpHash = createHash("sha256")
    .update(args.rpId ?? FIXTURE_RP_ID)
    .digest()
  let flags = 0x01 // user present
  if (args.userVerified !== false) flags |= 0x04
  if (args.attested) flags |= 0x40
  const counter = Buffer.alloc(4)
  counter.writeUInt32BE(args.counter)
  const parts: Buffer[] = [rpHash, Buffer.from([flags]), counter]
  if (args.attested) {
    const credIdLength = Buffer.alloc(2)
    credIdLength.writeUInt16BE(args.attested.credentialId.length)
    parts.push(
      Buffer.alloc(16), // AAGUID
      credIdLength,
      args.attested.credentialId,
      args.attested.cosePublicKey,
    )
  }
  return Buffer.concat(parts)
}

function clientDataBytes(
  type: string,
  challenge: string,
  origin = FIXTURE_ORIGIN,
): Buffer {
  return Buffer.from(
    JSON.stringify({ type, challenge, origin, crossOrigin: false }),
    "utf8",
  )
}

export function makeRegistrationCredential(args: {
  credential: FixtureCredential
  challenge: string
  counter?: number
  fmt?: "none" | "packed"
  userVerified?: boolean
  origin?: string
  rpId?: string
}) {
  const clientData = clientDataBytes(
    "webauthn.create",
    args.challenge,
    args.origin,
  )
  const authData = authDataBytes({
    rpId: args.rpId,
    counter: args.counter ?? 1,
    userVerified: args.userVerified,
    attested: args.credential,
  })
  const fmt = args.fmt ?? "none"
  const attStmt = new Map<unknown, CborValue>()
  if (fmt === "packed") {
    const signed = Buffer.concat([
      authData,
      createHash("sha256").update(clientData).digest(),
    ])
    attStmt.set("sig", cryptoSign("sha256", signed, args.credential.privateKey))
    attStmt.set("alg", -7)
  }
  const attestationObject = cborEncode(
    new Map<unknown, CborValue>([
      ["fmt", fmt],
      ["attStmt", attStmt],
      ["authData", authData],
    ]),
  )
  return {
    id: b64urlEncode(args.credential.credentialId),
    rawId: b64urlEncode(args.credential.credentialId),
    type: "public-key",
    transports: ["internal"],
    response: {
      clientDataJSON: b64urlEncode(clientData),
      attestationObject: b64urlEncode(attestationObject),
    },
  }
}

export function makeAuthenticationCredential(args: {
  credential: FixtureCredential
  challenge: string
  counter: number
  userVerified?: boolean
  origin?: string
  rpId?: string
  tamperSignature?: boolean
}) {
  const clientData = clientDataBytes(
    "webauthn.get",
    args.challenge,
    args.origin,
  )
  const authData = authDataBytes({
    rpId: args.rpId,
    counter: args.counter,
    userVerified: args.userVerified,
  })
  const signed = Buffer.concat([
    authData,
    createHash("sha256").update(clientData).digest(),
  ])
  const signature = cryptoSign("sha256", signed, args.credential.privateKey)
  if (args.tamperSignature) signature[10] ^= 0xff
  return {
    id: b64urlEncode(args.credential.credentialId),
    rawId: b64urlEncode(args.credential.credentialId),
    type: "public-key",
    transports: ["internal"],
    response: {
      clientDataJSON: b64urlEncode(clientData),
      authenticatorData: b64urlEncode(authData),
      signature: b64urlEncode(signature),
    },
  }
}
