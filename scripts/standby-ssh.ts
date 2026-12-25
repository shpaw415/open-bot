import { createHash } from "node:crypto"
import { fields, operatorInput } from "../apps/control/src/nodes/operator-files"
import { type Peer, sshOptions } from "../apps/control/src/nodes/ssh"
import { canonical, check, identity } from "./offline-storage"
import { ed25519 } from "./ovh-bootstrap"
import { cloudInit } from "./ovh-node-probe"
import { publicKey } from "./register-scaling-nodes"

export function witnessPeer(path: string, witness: Peer) {
  fields(witness, ["address", "port", "user", "identity", "knownHosts"])
  check(typeof witness.user === "string")
  const options = sshOptions(witness)
  const ids = [path, witness.identity, witness.knownHosts].map((name) => {
    const f = canonical(name)
    check(f.nlink === 1n)
    return identity(f)
  })
  check(new Set(ids).size === ids.length)
  const key = operatorInput(witness.identity)
  const pins = operatorInput(witness.knownHosts)
  const address =
    witness.port === 22
      ? witness.address
      : `[${witness.address}]:${witness.port}`
  const line = new TextDecoder("utf-8", { fatal: true })
    .decode(pins.bytes)
    .replace(/\n$/, "")
  check(line.startsWith(`${address} `))
  const host = ed25519(line.slice(address.length + 1))
  const client = publicKey(witness.identity)
  check(host !== client)
  const fingerprint = (blob: string) =>
    createHash("sha256").update(Buffer.from(blob, "base64")).digest("hex")
  function current() {
    check(key.current() && pins.current())
  }
  current()
  return {
    options,
    current,
    host: fingerprint(host),
    client: fingerprint(client),
  }
}

export function machine() {
  check(JSON.parse(cloudInit("status", "--format", "json")).status === "done")
  return cloudInit("query", "v1.instance_id")
}
