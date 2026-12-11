// `node:crypto` under `nodejs_compat`, which both wrangler files enable:
// what plugin-kit's vendored-file verifier hashes with. This workspace has
// no @types/node, so the module's declaration is written here, for the
// surface that verifier uses.
declare module "node:crypto" {
  type BinaryLike = string | ArrayBuffer | ArrayBufferView
  interface Hash {
    update(data: BinaryLike): Hash
    digest(encoding: "hex" | "base64"): string
    digest(): Uint8Array
  }
  function createHash(algorithm: "sha512" | "sha256" | "sha1"): Hash
}
