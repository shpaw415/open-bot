import { randomBytes } from "node:crypto"
import { join } from "node:path"
import {
  sandboxAgentsMd,
  sandboxHeaders,
  sandboxIsolationArgs,
  sandboxOpencodeConfig,
} from "../sandbox"
import { type Renew, runNodeLease } from "./node-lease"
import { operatorFile } from "./operator-files"
import { unavailable } from "./protocol"
import {
  type SandboxGrant,
  sandboxDigest,
  sandboxProfile,
  sandboxSnapshot,
} from "./sandbox-grant"
import { sandboxRelay } from "./sandbox-relay"
import { sandboxTurn } from "./sandbox-turn"
import { dockerCLI, dockerEnv } from "./supervisor"

function docker(args: string[], stdin?: string, password?: string) {
  const result = Bun.spawnSync([...dockerCLI, ...args], {
    stdin: stdin === undefined ? "ignore" : Buffer.from(stdin),
    stdout: "pipe",
    stderr: "ignore",
    timeout: args[0] === "create" ? 30000 : 10000,
    killSignal: "SIGKILL",
    env: password
      ? { ...dockerEnv, OPENCODE_SERVER_PASSWORD: password }
      : dockerEnv,
  })
  if (result.exitCode !== 0) throw unavailable()
  return result.stdout.toString().trim()
}

// Docker can finish a create after the CLI has timed out. Search only for
// this attempt, never by a reusable name. An uncertain create always fails
// the lease, even if best-effort removal succeeds.
export async function createScratch(create: (label: string) => string) {
  const label = `open-bot-sandbox-attempt=${crypto.randomUUID()}`
  try {
    const id = create(label)
    if (!/^[a-f0-9]{64}$/.test(id)) throw unavailable()
    return id
  } catch {
    for (const wait of [0, 1000, 2000, 4000, 8000]) {
      if (wait) await Bun.sleep(wait)
      const id = docker([
        "ps",
        "-aq",
        "--no-trunc",
        "--filter",
        `label=${label}`,
      ])
      if (!id) continue
      if (/^[a-f0-9]{64}$/.test(id)) docker(["rm", "-f", "-v", id])
      break
    }
    throw unavailable()
  }
}

async function runSandbox(grant: SandboxGrant, renew: Renew) {
  const profile = sandboxProfile(grant)
  let input: string | undefined
  function receive(payload: string) {
    const text = Buffer.from(payload, "base64").toString("utf8")
    const encoded = sandboxSnapshot(text)
    if (encoded.inputHash !== grant.inputHash || encoded.payload !== payload)
      throw unavailable()
    input = text
  }
  if (!(await renew("start", grant.inputHash ? receive : undefined))) return

  // Anonymous Docker volumes never attach an existing workspace by name.
  // The placement charges a slot. Docker owns the physical volume identity.
  const generation = grant.assignment.generation
  const password = randomBytes(32).toString("hex")
  const id = await createScratch((label) =>
    docker(
      [
        "create",
        "--label",
        label,
        "--pull=never",
        "--network=none",
        "--restart=no",
        "--log-driver=none",
        "--label",
        `open-bot-sandbox-lease=${generation}`,
        "--volume",
        "/workspace",
        ...sandboxIsolationArgs(profile),
        grant.image,
      ],
      undefined,
      password,
    ),
  )
  let volume: string | undefined
  let relay: Awaited<ReturnType<typeof sandboxRelay>> | undefined
  try {
    volume = docker([
      "container",
      "inspect",
      "--format",
      '{{range .Mounts}}{{if eq .Destination "/workspace"}}{{.Name}}{{end}}{{end}}',
      id,
    ])
    if (!/^[a-f0-9]{64}$/.test(volume)) throw unavailable()
    if (!(await renew("starting"))) return
    docker(["start", id])
    const write = (file: string, text: string) =>
      docker(
        [
          "exec",
          "-i",
          id,
          "sh",
          "-ec",
          'umask 077; cat > "$1"',
          "sandbox",
          file,
        ],
        text,
      )
    const home = "/home/sandbox/.config/opencode"
    if (!(await renew("starting"))) return
    docker(["exec", id, "mkdir", "-p", home, "/home/sandbox/.open-bot"])
    // A local token only. No provider key or control credential enters Docker.
    if (!(await renew("starting"))) return
    write(
      `${home}/opencode.json`,
      JSON.stringify(
        sandboxOpencodeConfig(profile, {
          brokerBase: grant.completion
            ? "http://127.0.0.1:4097/v1"
            : "http://127.0.0.1:1",
          brokerToken: grant.completion
            ? randomBytes(32).toString("hex")
            : "disabled",
          mcp: {},
        }),
      ),
    )
    if (!(await renew("starting"))) return
    write(`${home}/AGENTS.md`, sandboxAgentsMd(profile))
    if (input !== undefined) {
      if (!(await renew("starting"))) return
      write("/workspace/input.txt", input)
    }
    if (!(await renew("starting"))) return
    if (grant.completion) {
      relay = grant.completion.turn
        ? sandboxTurn(id, grant.completion.requestHash)
        : await sandboxRelay(id, grant.completion.requestHash)
      if (!(await renew("starting"))) return
    }
    docker(["exec", id, "touch", "/home/sandbox/.open-bot/ready"])
    let ready = false
    for (;;) {
      if (docker(["inspect", "-f", "{{.State.Status}}", id]) !== "running")
        throw unavailable()
      if (!ready) {
        const status = docker(
          [
            "exec",
            "-i",
            id,
            "sh",
            "-c",
            'curl -s -o /dev/null -w "%{http_code}" --max-time 1 -K - http://127.0.0.1:4096/global/health || true',
          ],
          `header = "Authorization: ${sandboxHeaders(password).authorization}"\n`,
        )
        ready = status === "200"
      }
      const allowed =
        ready && relay
          ? await relay.renew(renew)
          : await renew(ready ? "running" : "starting")
      if (!allowed) return
      await Bun.sleep(400)
    }
  } finally {
    relay?.close()
    removeSandbox(id, volume)
  }
}

function removeSandbox(id: string, volume?: string) {
  docker(["rm", "-f", "-v", id])
  if (
    !volume ||
    !/^[a-f0-9]{64}$/.test(volume) ||
    docker(["volume", "ls", "-q", "--filter", `name=${volume}`]) ||
    docker(["ps", "-aq", "--no-trunc", "--filter", `id=${id}`])
  )
    throw unavailable()
}

export async function superviseSandbox(directory: string, request: string) {
  const file = operatorFile(join(directory, "sandbox.json"))
  const grant = file.value as SandboxGrant
  const digest = sandboxDigest(grant)
  if (request !== `ob-sandbox-v1 ${digest}`) throw unavailable()
  sandboxProfile(grant)
  await runNodeLease(
    directory,
    "sandbox",
    digest,
    grant.expiresAt,
    file.current,
    (renew) => runSandbox(grant, renew),
  )
}

if (import.meta.main) {
  try {
    await superviseSandbox(
      process.argv[2],
      process.env.SSH_ORIGINAL_COMMAND ?? "",
    )
    process.exit(0)
  } catch {
    process.exit(1)
  }
}
