// Browser-side WebAuthn helpers for passkey-as-second-factor. The control
// plane speaks base64url JSON for every byte field (challenge, ids,
// attestation/signature payloads); these helpers translate to and from
// the ArrayBuffer shapes navigator.credentials wants. Kept dependency
// free on purpose — the server side (apps/control/src/webauthn.ts)
// verifies exactly what credentialToJson emits.

export function base64urlToBuffer(value: string): ArrayBuffer {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/")
  const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4)
  const binary = atob(padded)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes.buffer
}

export function bufferToBase64url(buffer: ArrayBuffer | Uint8Array): string {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer)
  let binary = ""
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

export function browserSupportsWebAuthn(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.PublicKeyCredential !== "undefined" &&
    typeof navigator.credentials?.create === "function"
  )
}

type CreationOptionsJson = {
  challenge: string
  user: { id: string }
  excludeCredentials?: { id: string }[]
  [key: string]: unknown
}

type RequestOptionsJson = {
  challenge: string
  allowCredentials?: { id: string }[]
  [key: string]: unknown
}

export type CredentialJson = {
  id: string
  rawId: string
  type: string
  transports: string[]
  response: Record<string, string>
}

function credentialToJson(credential: PublicKeyCredential): CredentialJson {
  const response: Record<string, string> = {}
  const raw = credential.response as AuthenticatorResponse & {
    attestationObject?: ArrayBuffer
    authenticatorData?: ArrayBuffer
    signature?: ArrayBuffer
    userHandle?: ArrayBuffer | null
  }
  response.clientDataJSON = bufferToBase64url(raw.clientDataJSON)
  if (raw.attestationObject) {
    response.attestationObject = bufferToBase64url(raw.attestationObject)
  }
  if (raw.authenticatorData) {
    response.authenticatorData = bufferToBase64url(raw.authenticatorData)
  }
  if (raw.signature) response.signature = bufferToBase64url(raw.signature)
  if (raw.userHandle) response.userHandle = bufferToBase64url(raw.userHandle)
  const transports =
    typeof (raw as AuthenticatorAttestationResponse).getTransports ===
    "function"
      ? (raw as AuthenticatorAttestationResponse).getTransports()
      : []
  return {
    id: credential.id,
    rawId: bufferToBase64url(credential.rawId),
    type: credential.type,
    transports,
    response,
  }
}

export async function startPasskeyRegistration(
  options: CreationOptionsJson,
): Promise<CredentialJson> {
  const publicKey: PublicKeyCredentialCreationOptions = {
    ...(options as unknown as PublicKeyCredentialCreationOptions),
    challenge: base64urlToBuffer(options.challenge),
    user: {
      ...(options.user as unknown as PublicKeyCredentialUserEntity),
      id: base64urlToBuffer(options.user.id),
    },
    excludeCredentials: (options.excludeCredentials ?? []).map((cred) => ({
      type: "public-key" as const,
      id: base64urlToBuffer(cred.id),
    })),
  }
  const credential = await navigator.credentials.create({ publicKey })
  if (!(credential instanceof PublicKeyCredential)) {
    throw new Error("passkey creation was cancelled")
  }
  return credentialToJson(credential)
}

export async function startPasskeyAuthentication(
  options: RequestOptionsJson,
): Promise<CredentialJson> {
  const publicKey: PublicKeyCredentialRequestOptions = {
    ...(options as unknown as PublicKeyCredentialRequestOptions),
    challenge: base64urlToBuffer(options.challenge),
    allowCredentials: (options.allowCredentials ?? []).map((cred) => ({
      type: "public-key" as const,
      id: base64urlToBuffer(cred.id),
      transports: (cred as { transports?: AuthenticatorTransport[] })
        .transports,
    })),
  }
  const credential = await navigator.credentials.get({ publicKey })
  if (!(credential instanceof PublicKeyCredential)) {
    throw new Error("passkey sign-in was cancelled")
  }
  return credentialToJson(credential)
}
