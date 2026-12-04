import { describe, expect, test } from "bun:test"
import {
  authenticationOptions,
  b64urlDecode,
  b64urlEncode,
  newChallenge,
  registrationOptions,
  verifyAuthentication,
  verifyRegistration,
} from "./webauthn"
import {
  FIXTURE_ORIGIN,
  FIXTURE_RP_ID,
  makeAuthenticationCredential,
  makeFixtureCredential,
  makeRegistrationCredential,
} from "./webauthn-fixture"

describe("base64url", () => {
  test("round-trips and rejects junk", () => {
    const bytes = Buffer.from([0xfb, 0xff, 0x00, 0x10, 0xab])
    expect(b64urlDecode(b64urlEncode(bytes))).toEqual(bytes)
    expect(b64urlDecode("not!!base64")).toBeNull()
    expect(b64urlDecode("")).toEqual(Buffer.alloc(0))
  })
})

describe("options", () => {
  test("registration offers ES256/EdDSA/RS256 with required UV", () => {
    const options = registrationOptions({
      rpId: FIXTURE_RP_ID,
      rpName: "open-bot",
      userId: "user-1",
      userName: "a@example.com",
      challenge: newChallenge(),
      excludeCredentialIds: ["cred-a"],
    })
    expect(options.pubKeyCredParams.map((row) => row.alg)).toEqual([
      -7, -8, -257,
    ])
    expect(options.authenticatorSelection.userVerification).toBe("required")
    expect(options.attestation).toBe("none")
    expect(options.excludeCredentials).toEqual([
      { type: "public-key", id: "cred-a" },
    ])
  })

  test("authentication allows only the given credentials", () => {
    const options = authenticationOptions({
      rpId: FIXTURE_RP_ID,
      challenge: newChallenge(),
      allow: [{ id: "cred-a", transports: ["internal"] }],
    })
    expect(options.userVerification).toBe("required")
    expect(options.allowCredentials).toEqual([
      { type: "public-key", id: "cred-a", transports: ["internal"] },
    ])
  })
})

describe("registration verification", () => {
  test("accepts a fmt none ES256 credential", () => {
    const credential = makeFixtureCredential()
    const challenge = newChallenge()
    const verified = verifyRegistration({
      credential: makeRegistrationCredential({ credential, challenge }),
      expectedChallenge: challenge,
      expectedOrigins: [FIXTURE_ORIGIN],
      expectedRpId: FIXTURE_RP_ID,
    })
    expect(verified.credentialId).toBe(b64urlEncode(credential.credentialId))
    expect(verified.publicKey).toBe(b64urlEncode(credential.cosePublicKey))
    expect(verified.counter).toBe(1)
    expect(verified.transports).toEqual(["internal"])
  })

  test("accepts packed self-attestation with a valid signature", () => {
    const credential = makeFixtureCredential()
    const challenge = newChallenge()
    const verified = verifyRegistration({
      credential: makeRegistrationCredential({
        credential,
        challenge,
        fmt: "packed",
      }),
      expectedChallenge: challenge,
      expectedOrigins: [FIXTURE_ORIGIN],
      expectedRpId: FIXTURE_RP_ID,
    })
    expect(verified.credentialId).toBe(b64urlEncode(credential.credentialId))
  })

  test("rejects a wrong challenge, origin, rpId or missing UV", () => {
    const credential = makeFixtureCredential()
    const challenge = newChallenge()
    const good = makeRegistrationCredential({ credential, challenge })
    expect(() =>
      verifyRegistration({
        credential: good,
        expectedChallenge: newChallenge(),
        expectedOrigins: [FIXTURE_ORIGIN],
        expectedRpId: FIXTURE_RP_ID,
      }),
    ).toThrow("challenge mismatch")
    expect(() =>
      verifyRegistration({
        credential: makeRegistrationCredential({
          credential,
          challenge,
          origin: "https://evil.example.com",
        }),
        expectedChallenge: challenge,
        expectedOrigins: [FIXTURE_ORIGIN],
        expectedRpId: FIXTURE_RP_ID,
      }),
    ).toThrow("origin mismatch")
    expect(() =>
      verifyRegistration({
        credential: makeRegistrationCredential({
          credential,
          challenge,
          rpId: "evil.example.com",
        }),
        expectedChallenge: challenge,
        expectedOrigins: [FIXTURE_ORIGIN],
        expectedRpId: FIXTURE_RP_ID,
      }),
    ).toThrow("rpId mismatch")
    expect(() =>
      verifyRegistration({
        credential: makeRegistrationCredential({
          credential,
          challenge,
          userVerified: false,
        }),
        expectedChallenge: challenge,
        expectedOrigins: [FIXTURE_ORIGIN],
        expectedRpId: FIXTURE_RP_ID,
      }),
    ).toThrow("user verification required")
  })
})

describe("authentication verification", () => {
  function registered() {
    const credential = makeFixtureCredential()
    return {
      credential,
      publicKey: b64urlEncode(credential.cosePublicKey),
    }
  }

  test("accepts a genuine assertion and returns the new counter", () => {
    const { credential, publicKey } = registered()
    const challenge = newChallenge()
    const result = verifyAuthentication({
      credential: makeAuthenticationCredential({
        credential,
        challenge,
        counter: 7,
      }),
      expectedChallenge: challenge,
      expectedOrigins: [FIXTURE_ORIGIN],
      expectedRpId: FIXTURE_RP_ID,
      storedPublicKey: publicKey,
      storedCounter: 3,
    })
    expect(result.counter).toBe(7)
  })

  test("rejects a tampered signature", () => {
    const { credential, publicKey } = registered()
    const challenge = newChallenge()
    expect(() =>
      verifyAuthentication({
        credential: makeAuthenticationCredential({
          credential,
          challenge,
          counter: 7,
          tamperSignature: true,
        }),
        expectedChallenge: challenge,
        expectedOrigins: [FIXTURE_ORIGIN],
        expectedRpId: FIXTURE_RP_ID,
        storedPublicKey: publicKey,
        storedCounter: 3,
      }),
    ).toThrow("signature invalid")
  })

  test("rejects a counter that does not increase (cloned key)", () => {
    const { credential, publicKey } = registered()
    const challenge = newChallenge()
    expect(() =>
      verifyAuthentication({
        credential: makeAuthenticationCredential({
          credential,
          challenge,
          counter: 3,
        }),
        expectedChallenge: challenge,
        expectedOrigins: [FIXTURE_ORIGIN],
        expectedRpId: FIXTURE_RP_ID,
        storedPublicKey: publicKey,
        storedCounter: 3,
      }),
    ).toThrow("signature counter did not increase")
  })

  test("allows the never-counting platform case (0 stays 0)", () => {
    const { credential, publicKey } = registered()
    const challenge = newChallenge()
    const result = verifyAuthentication({
      credential: makeAuthenticationCredential({
        credential,
        challenge,
        counter: 0,
      }),
      expectedChallenge: challenge,
      expectedOrigins: [FIXTURE_ORIGIN],
      expectedRpId: FIXTURE_RP_ID,
      storedPublicKey: publicKey,
      storedCounter: 0,
    })
    expect(result.counter).toBe(0)
  })

  test("rejects an assertion from a different key than stored", () => {
    const { publicKey } = registered()
    const other = makeFixtureCredential()
    const challenge = newChallenge()
    expect(() =>
      verifyAuthentication({
        credential: makeAuthenticationCredential({
          credential: other,
          challenge,
          counter: 9,
        }),
        expectedChallenge: challenge,
        expectedOrigins: [FIXTURE_ORIGIN],
        expectedRpId: FIXTURE_RP_ID,
        storedPublicKey: publicKey,
        storedCounter: 3,
      }),
    ).toThrow("signature invalid")
  })
})
