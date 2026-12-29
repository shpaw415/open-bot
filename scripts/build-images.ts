#!/usr/bin/env bun
import { join } from "node:path"

const root = join(import.meta.dir, "..")

// Provision the trusted adapter separately. Keep stdout usable as
// TEST_WORKER_IMAGE and never select a mutable tag for dispatch.
const args = process.argv.slice(2)
if (args.length === 1 && args[0] === "--blood") {
  const result = Bun.spawnSync(["sh", join(root, "images/blood/build.sh")], {
    stdout: "inherit", stderr: "inherit",
  })
  process.exit(result.exitCode ?? 1)
}
if (args.length === 1 && args[0] === "--worker") {
  const result = Bun.spawnSync(
    [
      "docker",
      "build",
      "--platform",
      "linux/amd64",
      "--network",
      "none",
      "--quiet",
      join(root, "images/worker"),
    ],
    { stderr: "inherit" },
  )
  if (result.exitCode !== 0) process.exit(result.exitCode ?? 1)
  const image = result.stdout.toString().trim()
  if (!/^sha256:[0-9a-f]{64}$/.test(image)) {
    console.error("Docker did not return one immutable Worker image ID")
    process.exit(1)
  }
  console.log(image)
  process.exit(0)
}
if (args.length) {
  console.error("usage: bun scripts/build-images.ts [--worker|--blood]")
  process.exit(2)
}

const steps: { label: string; command: string; args: string[] }[] = [
  {
    label: "Updating seed skills index",
    command: "bun",
    args: [join(root, "scripts/gen-agents.ts")],
  },
  {
    label: "Building open-bot-opencode:local",
    command: "docker",
    args: [
      "build",
      "-t",
      "open-bot-opencode:local",
      "-f",
      join(root, "images/opencode/Dockerfile"),
      root,
    ],
  },
  {
    label: "Building open-bot-computer:local",
    command: "docker",
    args: [
      "build",
      "-t",
      "open-bot-computer:local",
      "-f",
      join(root, "images/computer/Dockerfile"),
      root,
    ],
  },
  {
    label: "Building open-bot-sandbox:local",
    command: "docker",
    args: [
      "build",
      "-t",
      "open-bot-sandbox:local",
      "-f",
      join(root, "images/sandbox/Dockerfile"),
      root,
    ],
  },
]

for (const [index, step] of steps.entries()) {
  console.log(`\n  (step ${index + 1}/${steps.length}) ${step.label}`)
  const result = Bun.spawnSync([step.command, ...step.args], {
    cwd: root,
    stdio: ["inherit", "inherit", "inherit"],
  })
  if (result.exitCode !== 0) {
    process.exit(result.exitCode ?? 1)
  }
}

console.log(
  "built open-bot-opencode:local, open-bot-computer:local and open-bot-sandbox:local",
)
