import { expect } from "bun:test"
import { sha256 } from "../passwords"
import { uploadWriter } from "./upload-writer"

// Use the actual fixed writer in the disposable agent after the dashboard
// exercise. No host path is mounted. The last case replaces its uploads dir.
export function verifyUploadWriter(agent: string) {
  const exec = [
    "/usr/bin/docker",
    "--host=unix:///var/run/docker.sock",
    "exec",
    "-i",
    "--user",
    "1000:1000",
    "--workdir",
    "/",
    agent,
    "python3",
    "-IS",
    "-c",
  ]
  function run(script: string, input = "") {
    return Bun.spawnSync([...exec, script, "nonce"], {
      stdin: Buffer.from(input),
      stdout: "pipe",
      stderr: "ignore",
      timeout: 5000,
    })
  }
  const name = "fedcba9876543210-test.txt"
  const path = "/home/agent/workspace/uploads"
  const check = (script: string) => {
    expect(
      run(
        `from pathlib import Path\nroot = Path("${path}")\ntarget = root / "${name}"\n${script}`,
      ).exitCode,
    ).toBe(0)
  }
  const send = (file: string, body: string) => {
    const manifest = JSON.stringify([[file, 4, sha256("test")]])
    const result = run(uploadWriter, `${manifest}\n${body}`)
    expect(result.stdout.toString()).toBe("nonce\n")
    expect(result.exitCode).toBe(1)
  }
  send(name, "bad!!")
  send(name, "te")
  send(name, "test")
  send("../outside.txt", "test!")
  check('assert not target.exists()\ntarget.write_bytes(b"original")')
  send(name, "test!")
  check(
    'assert target.read_bytes() == b"original"\ntarget.unlink()\nroot.rename(root.with_name("real"))\nroot.symlink_to("real")',
  )
  send(name, "test!")
  check("assert not target.exists()")
}
