import { join } from "node:path"
import { docker } from "./ssh-test-support"

// Mount only the disposable fixture trees. The destination gets no seed values.
export function exerciseProfile(root: string, mode: "seed" | "read") {
  const image = process.env.TEST_NODE_AGENT_IMAGE
  if (!image || !/^sha256:[a-f0-9]{64}$/.test(image))
    throw Error("Pin the desktop agent image")
  const id = docker(
    "create",
    "--pull=never",
    "--network=none",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--read-only",
    "--tmpfs=/tmp:rw,nosuid,nodev",
    "--shm-size=256m",
    "--memory=2g",
    "--user",
    `${process.getuid?.()}:${process.getgid?.()}`,
    "--workdir=/tmp",
    "-e",
    "HOME=/home/agent",
    "--mount",
    `type=bind,src=${join(root, "profile")},dst=/home/agent`,
    "--mount",
    `type=bind,src=${join(root, "tools")},dst=/usr/local`,
    "--mount",
    `type=bind,src=${join(import.meta.dir, "profile-fixture.py")},dst=/fixture.py,readonly`,
    "--entrypoint=/usr/bin/python3",
    image,
    "-I",
    "/fixture.py",
    mode,
  )
  try {
    const result = Bun.spawnSync(
      [
        "/usr/bin/docker",
        "--host=unix:///var/run/docker.sock",
        "start",
        "-a",
        id,
      ],
      { stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 45000 },
    )
    const output = result.stdout.toString().trim()
    const status = docker("inspect", "-f", "{{.State.ExitCode}}", id)
    if (
      status === "1" &&
      result.exitCode === 1 &&
      [
        "sync",
        "workspace",
        "plugin",
        "tool",
        "browser",
        "empty-browser",
      ].includes(output)
    )
      throw Error(`Desktop profile ${mode} failed at ${output}`)
    if (result.exitCode !== 0 || status !== "0")
      throw Error(`Desktop profile ${mode} failed`)
    let values: Record<string, unknown>
    try {
      values = JSON.parse(output)
    } catch {
      throw Error("Invalid desktop profile evidence")
    }
    const fields = ["workspace", "tool", "plugin", "cookie", "storage"]
    const hashes = fields.map((field) => values?.[field])
    if (
      new Set(hashes).size !== fields.length ||
      !hashes.every(
        (hash) => typeof hash === "string" && /^[0-9a-f]{64}$/.test(hash),
      )
    )
      throw Error("Invalid desktop profile evidence")
    return Object.fromEntries(fields.map((field) => [field, values[field]]))
  } finally {
    docker("rm", "-f", "-v", id)
  }
}
