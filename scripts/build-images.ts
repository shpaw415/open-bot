#!/usr/bin/env bun
import { join } from "node:path"

const root = join(import.meta.dir, "..")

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
