import { randomBytes } from "node:crypto"
import { isIPv4 } from "node:net"
import { resolve } from "node:path"
import { fields, operatorInput } from "../apps/control/src/nodes/operator-files"
import { unavailable } from "../apps/control/src/nodes/protocol"
import { sshOptions } from "../apps/control/src/nodes/ssh"
import { instanceStamp } from "./ovh-node-probe"
import { probe, publicKey } from "./register-scaling-nodes"
import { nodeGrant } from "./scaling-node"
import { previewScalingPlan } from "./scaling-plan"

export type NovaBootstrap = {
  images: Record<string, string>
  address: string
  probeKey: string
  identity: string
  knownHosts: string
}

const command =
  "cd /opt/open-bot && exec /usr/local/bin/bun --no-env-file /opt/open-bot/scripts/ovh-node-probe.ts"
export function ed25519(key: string) {
  if (
    typeof key !== "string" ||
    !/^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43}$/.test(key)
  )
    throw unavailable()
  const blob = key.slice(12)
  const bytes = Buffer.from(blob, "base64")
  if (
    bytes.length !== 51 ||
    bytes.readUInt32BE(15) !== 32 ||
    bytes.toString("base64") !== blob
  )
    throw unavailable()
  return blob
}

export function prepareBootstrap(
  text: string,
  input: NovaBootstrap,
  exchange = probe,
) {
  fields(input, ["images", "address", "probeKey", "identity", "knownHosts"])
  const { address, probeKey, identity, knownHosts } = input
  const plan = previewScalingPlan(text)
  if (
    !plan.pool ||
    typeof address !== "string" ||
    !isIPv4(address) ||
    !/^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.)/.test(address) ||
    ![identity, knownHosts].every(
      (p) => typeof p === "string" && p === resolve(p),
    ) ||
    identity === knownHosts
  )
    throw unavailable()
  const blob = ed25519(probeKey)
  const options = sshOptions({
    address,
    user: "ob-probe",
    port: 22,
    identity,
    knownHosts,
  })
  const { region, capacity, images } = nodeGrant({
    id: "pool-template",
    region: plan.region,
    capacity: plan.pool.capacity,
    images: input.images,
  })
  const grant = (id: string) => ({ id, region, capacity, images })

  function userData(node: string) {
    // JSON is a YAML subset. Only canonical public material is written to
    // the config drive. The image supplies the account and reviewed code.
    const data = {
      users: [],
      disable_root: true,
      ssh_pwauth: false,
      allow_public_ssh_keys: false,
      ssh_deletekeys: true,
      ssh_genkeytypes: ["ed25519"],
      write_files: [
        {
          path: "/etc/open-bot/capacity.json",
          owner: "ob-probe:ob-probe",
          permissions: "0400",
          content: JSON.stringify(grant(node)),
          defer: true,
        },
        {
          path: "/etc/ssh/authorized_keys/ob-probe",
          owner: "root:root",
          permissions: "0644",
          content: `restrict,command="${command}" ${probeKey}\n`,
          defer: true,
        },
      ],
    }
    return Buffer.from(`#cloud-config\n${JSON.stringify(data)}\n`).toString(
      "base64",
    )
  }

  function keyLease() {
    const key = operatorInput(identity)
    if (publicKey(identity) !== blob || !key.current()) throw unavailable()
    return key.current
  }

  function probeTarget(node: string) {
    const keyCurrent = keyLease()
    const pins = operatorInput(knownHosts)
    const line = pins.bytes.toString("utf8").replace(/\n$/, "")
    if (
      !line.startsWith(`${address} `) ||
      ed25519(line.slice(address.length + 1)) === blob
    )
      throw unavailable()
    return {
      options,
      grant: nodeGrant(grant(node)),
      current: () => keyCurrent() && pins.current(),
    }
  }

  async function verify(
    node: string,
    machine: string,
    signal: AbortSignal,
    current: () => boolean,
  ) {
    const target = probeTarget(node)
    const valid = () => !signal.aborted && target.current()
    const nonce = randomBytes(32).toString("hex")
    const request = ["ob-capacity-v1", target.grant.digest, nonce].join(" ")
    if (!valid() || !current()) throw unavailable()
    const response = await exchange(options, request, signal)
    const suffix = response.slice(request.length + 1)
    if (
      !response.startsWith(`${request} `) ||
      !/^[a-f0-9]{64} [a-f0-9]{64} [a-f0-9]{64}\n$/.test(suffix) ||
      suffix.split(" ")[2] !== `${instanceStamp(nonce, machine)}\n` ||
      !valid() ||
      !current()
    )
      throw unavailable()
    return valid
  }
  return { address, userData, verify, keyLease, probeTarget }
}
