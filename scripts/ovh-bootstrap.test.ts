import { expect, test } from "bun:test"
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { sshOptions } from "../apps/control/src/nodes/ssh"
import {
  docker,
  forcedKeys,
  run,
  startListener,
} from "../apps/control/src/nodes/ssh-test-support"
import { prepareBootstrap } from "./ovh-bootstrap"
import { dockerVacancy, inspectBoot, instanceStamp } from "./ovh-node-probe"
import { probe } from "./register-scaling-nodes"

test("incomplete cloud-init or malformed instance data fails before reading any image grant", async () => {
  for (const status of [
    "running",
    "disabled",
    "error",
    "not started",
    "done",
  ]) {
    let reads = 0
    await expect(
      inspectBoot("/nonexistent", "", (cmd) => {
        reads++
        return cmd === "status" ? JSON.stringify({ status }) : "bad-id"
      }),
    ).rejects.toThrow("unavailable")
    expect(reads).toBe(status === "done" ? 2 : 1)
  }
})

test("pool vacancy checks stopped containers, retained volumes and custom networks without exposing identifiers", () => {
  const calls: string[][] = []
  expect(
    dockerVacancy((...args) => {
      calls.push(args)
      return ""
    }),
  ).toBe("empty")
  expect(calls).toEqual([
    ["ps", "--all", "--quiet"],
    ["volume", "ls", "--quiet"],
    ["network", "ls", "--quiet", "--filter", "type=custom"],
  ])
  for (const [command] of calls) {
    expect(dockerVacancy((cmd) => (cmd === command ? "private-id" : ""))).toBe(
      "busy",
    )
    expect(() =>
      dockerVacancy((cmd) => {
        if (cmd === command) throw Error("unavailable")
        return ""
      }),
    ).toThrow()
  }
})

test.skipIf(process.env.TEST_NODE_DOCKER !== "1")(
  "cloud-init file schema and real restricted SSH inspect the booted host and every role",
  async () => {
    const dir = mkdtempSync(join(homedir(), ".ob-boot-"))
    let listener: Awaited<ReturnType<typeof startListener>> | undefined
    try {
      const machine = crypto.randomUUID()
      const node = `pool-${crypto.randomUUID()}`
      const grant = join(dir, "capacity.json")
      const script = join(dir, "fixture.ts")
      // Run the real probe with synthetic cloud-init status and instance data.
      const source = join(import.meta.dir, "ovh-node-probe.ts")
      for (const path of [source, process.execPath, script, grant])
        if (!/^\/[a-zA-Z0-9_./@-]+$/.test(path)) throw Error("Invalid path")
      writeFileSync(
        script,
        [
          `import {inspectBoot} from ${JSON.stringify(source)}`,
          `const query = cmd => cmd==='status' ? JSON.stringify({status:'done'}) : ${JSON.stringify(machine)}`,
          `console.log(await inspectBoot(${JSON.stringify(grant)},process.env.SSH_ORIGINAL_COMMAND,query))`,
        ].join("\n"),
      )
      forcedKeys(dir, `${process.execPath} --no-env-file ${script}`)
      const pub = (name: string) =>
        readFileSync(join(dir, `${name}.pub`), "utf8")
          .split(" ")
          .slice(0, 2)
          .join(" ")
      listener = await startListener(dir)
      chmodSync(listener.peer.knownHosts, 0o600)
      const options = sshOptions(listener.peer)
      const address = "10.10.0.20"
      const knownHosts = join(dir, "pinned")
      writeFileSync(knownHosts, `${address} ${pub("host")}\n`, { mode: 0o600 })
      const pin = (name: string) =>
        docker("image", "inspect", "--format", "{{.Id}}", name)
      const settings = {
        address,
        probeKey: pub("key"),
        knownHosts,
        identity: listener.peer.identity,
        images: {
          agent: pin("open-bot-opencode:local"),
          screen: pin("open-bot-computer:local"),
          memory: pin("ghcr.io/volcengine/openviking:latest"),
          worker: process.env.TEST_WORKER_IMAGE ?? "",
          sandbox: pin("open-bot-sandbox:local"),
        },
      }
      const plan = JSON.parse(
        readFileSync(
          join(import.meta.dir, "../deploy/scaling.example.json"),
          "utf8",
        ),
      )
      plan.pool.capacity = {
        cpuMillis: 2000,
        memoryMiB: 2560,
        diskMiB: 1,
        volumeSlots: 3,
        kinds: ["desktop", "worker", "sandbox"],
      }
      const boot = prepareBootstrap(
        JSON.stringify(plan),
        settings,
        (_, request, signal) => probe(options, request, signal),
      )
      const config = Buffer.from(boot.userData(node), "base64").toString()
      const file = join(dir, "cloud.yaml")
      writeFileSync(file, config, { mode: 0o600 })
      expect(run("/usr/bin/cloud-init", "schema", "-c", file)).toContain(
        "Valid schema",
      )
      const [spec] = JSON.parse(
        config.slice("#cloud-config\n".length),
      ).write_files
      writeFileSync(grant, spec.content, { mode: 0o400 })
      const signal = AbortSignal.timeout(15000)
      const valid = await boot.verify(node, machine, signal, () => true)
      expect(valid()).toBeTrue()
      const target = boot.probeTarget(node)
      const nonce = "1".repeat(64)
      const request = `ob-memory-v1 ${target.grant.digest} ${nonce}`
      const report = await probe(options, request, signal)
      expect(report.startsWith(`${request} `)).toBeTrue()
      expect(report.endsWith(` ${instanceStamp(nonce, machine)}\n`)).toBeTrue()
      expect(report.slice(request.length + 1)).toMatch(
        /^[a-f0-9]{64} [a-f0-9]{64} [0-9]+ [a-f0-9]{64}\n$/,
      )
      await expect(
        boot.verify(node, crypto.randomUUID(), signal, () => true),
      ).rejects.toThrow()
      await expect(
        boot.verify(`pool-${crypto.randomUUID()}`, machine, signal, () => true),
      ).rejects.toThrow()
      const activity = `ob-activity-v1 ${target.grant.digest} ${nonce}`
      const result = await probe(options, activity, AbortSignal.timeout(15000))
      expect(result.startsWith(`${activity} `)).toBeTrue()
      expect(result.slice(activity.length + 1)).toMatch(
        /^[a-f0-9]{64} [a-f0-9]{64} [0-9]+ (busy|empty) [a-f0-9]{64}\n$/,
      )
      expect(result.endsWith(` ${instanceStamp(nonce, machine)}\n`)).toBeTrue()
      await expect(probe(options, "not-a-probe")).rejects.toThrow()
      let revoked = false
      await expect(
        inspectBoot(
          grant,
          activity,
          (cmd) =>
            cmd === "status" ? JSON.stringify({ status: "done" }) : machine,
          (cmd) => {
            if (cmd === "network") {
              rmSync(grant)
              writeFileSync(grant, spec.content, { mode: 0o400 })
              revoked = true
            }
            return ""
          },
        ),
      ).rejects.toThrow()
      expect(revoked).toBeTrue()
    } finally {
      await listener?.disconnect()
      rmSync(dir, { recursive: true, force: true })
    }
  },
)
