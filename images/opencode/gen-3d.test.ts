import { expect, test } from "bun:test"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const script = join(import.meta.dir, "gen-3d.ts")

async function run(home: string, ...args: string[]) {
  const proc = Bun.spawn(["bun", script, ...args], {
    env: { ...process.env, HOME: home },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { code, stdout, stderr }
}

function seed(home: string, marker: object, auth?: object) {
  mkdirSync(join(home, ".config/open-bot"), { recursive: true })
  writeFileSync(
    join(home, ".config/open-bot/model3d.json"),
    JSON.stringify(marker),
  )
  if (auth) {
    writeFileSync(
      join(home, ".config/open-bot/model3d-auth.json"),
      JSON.stringify(auth),
    )
  }
}

test("prints usage without a prompt", async () => {
  const home = mkdtempSync(join(tmpdir(), "gen-3d-"))
  const result = await run(home)
  expect(result.code).toBe(1)
  expect(result.stderr).toContain("usage")
})

test("--help prints usage and never starts a generation", async () => {
  const home = mkdtempSync(join(tmpdir(), "gen-3d-"))
  // Fully configured provider: the old code submitted "--help" as the prompt
  // and billed a generation.
  seed(home, { provider: "tripo", model: "latest" }, { token: "t" })
  for (const argv of [
    ["--help"],
    ["-h"],
    ["help"],
    ["--help", "-o", "x.glb"],
  ]) {
    const result = await run(home, ...argv)
    expect(result.code).toBe(0)
    expect(result.stdout).toContain("usage: gen-3d")
  }
  expect(existsSync(join(home, ".open-bot/gen-3d-jobs.json"))).toBe(false)
})

test("unknown flags fail as usage errors, not prompts", async () => {
  const home = mkdtempSync(join(tmpdir(), "gen-3d-"))
  seed(home, { provider: "tripo", model: "latest" }, { token: "t" })
  const result = await run(home, "--model", "fancy", "a ceramic owl")
  expect(result.code).toBe(1)
  expect(result.stderr).toContain("unknown option: --model")
  expect(result.stderr).toContain("gen-3d --help")
})

test("points at the gpio-3d fallback when nothing is configured", async () => {
  const home = mkdtempSync(join(tmpdir(), "gen-3d-"))
  const result = await run(home, "a ceramic owl")
  expect(result.code).toBe(1)
  expect(result.stderr).toContain("no 3d model provider configured")
  expect(result.stderr).toContain("gpio-3d")
})

test("rejects an unsupported provider", async () => {
  const home = mkdtempSync(join(tmpdir(), "gen-3d-"))
  seed(home, { provider: "other", model: "m" }, { token: "t" })
  const result = await run(home, "a ceramic owl")
  expect(result.code).toBe(1)
  expect(result.stderr).toContain("unsupported 3d model provider")
})

test("fails without credentials on every provider", async () => {
  for (const provider of ["meshy", "tripo", "replicate", "fal"]) {
    const home = mkdtempSync(join(tmpdir(), "gen-3d-"))
    seed(home, { provider, model: "m" })
    const result = await run(home, "a ceramic owl")
    expect(result.code).toBe(1)
    expect(result.stderr).toContain("missing 3d credentials")
  }
})

test("image wires the cli, auth script, and seed skill", () => {
  const dockerfile = readFileSync(join(import.meta.dir, "Dockerfile"), "utf8")
  expect(dockerfile).toContain(
    "COPY images/opencode/apply-model3d-auth.sh /opt/open-bot/apply-model3d-auth.sh",
  )
  expect(dockerfile).toContain(
    "COPY images/opencode/gen-3d.ts /opt/open-bot/gen-3d.ts",
  )
  expect(dockerfile).toContain("/usr/local/bin/gen-3d")
  const entrypoint = readFileSync(
    join(import.meta.dir, "entrypoint.sh"),
    "utf8",
  )
  expect(entrypoint).toContain("for skill_dir in /opt/open-bot/seed/skills/*/")
  const skill = readFileSync(
    join(import.meta.dir, "seed/skills/gen-3d/SKILL.md"),
    "utf8",
  )
  expect(skill).toContain("name: gen-3d")
  expect(skill).toContain("gpio-3d")
})

test("status lists an empty journal and rejects unknown job ids", async () => {
  const home = mkdtempSync(join(tmpdir(), "gen-3d-"))
  const empty = await run(home, "status")
  expect(empty.code).toBe(0)
  expect(empty.stdout).toContain("(no gen-3d jobs)")
  const missing = await run(home, "status", "task_nope")
  expect(missing.code).toBe(1)
  expect(missing.stderr).toContain("no gen-3d job task_nope")
  const download = await run(home, "download", "task_nope")
  expect(download.code).toBe(1)
  expect(download.stderr).toContain("no gen-3d job task_nope")
  const noId = await run(home, "resume")
  expect(noId.code).toBe(1)
  expect(noId.stderr).toContain("usage: gen-3d resume JOB_ID")
})

test("status shows a journaled job without touching the network", async () => {
  const home = mkdtempSync(join(tmpdir(), "gen-3d-"))
  mkdirSync(join(home, ".open-bot"), { recursive: true })
  writeFileSync(
    join(home, ".open-bot/gen-3d-jobs.json"),
    JSON.stringify({
      jobs: [
        {
          id: "task_1",
          provider: "tripo",
          prompt: "a ceramic owl",
          model: "latest",
          out: "/home/agent/workspace/owl.glb",
          status: "success",
          resultUrl: "https://cdn.example/owl.glb",
          submittedAt: 1,
          updatedAt: 1,
        },
      ],
    }),
  )
  const result = await run(home, "status", "task_1")
  expect(result.code).toBe(0)
  expect(result.stdout).toContain("[task_1] tripo success")
  expect(result.stdout).toContain("a ceramic owl")
  expect(result.stdout).toContain("gen-3d download task_1")
})

test("the tripo bridge requires credentials and the tripo provider", async () => {
  const home = mkdtempSync(join(tmpdir(), "gen-3d-"))
  seed(home, { provider: "tripo", model: "latest" })
  const noAuth = await run(home, "tripo", "rig", "--help")
  expect(noAuth.code).toBe(1)
  expect(noAuth.stderr).toContain("missing 3d credentials")
  seed(home, { provider: "meshy", model: "meshy-5" }, { token: "t" })
  const wrongProvider = await run(home, "tripo", "rig", "--help")
  expect(wrongProvider.code).toBe(1)
  expect(wrongProvider.stderr).toContain("needs the tripo 3d provider")
  const noArgs = await run(home, "tripo")
  expect(noArgs.code).toBe(1)
  expect(noArgs.stderr).toContain("usage: gen-3d tripo")
})

test("Meshy CLI quotes without billing, creates once, and resumes owned assets", async () => {
  const home = mkdtempSync(join(tmpdir(), "gen-3d-mesh-"))
  const id = crypto.randomUUID()
  const input = join(home, "test.png")
  writeFileSync(input, "image")
  const calls: string[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      if (new URL(req.url).pathname !== "/llm/v1/meshy" || req.headers.get("authorization") !== "Bearer desktop")
        return new Response(null, { status: 401 })
      const body = await req.json()
      calls.push(body.action)
      if (body.action === "get") return Response.json({ id, status: "SUCCEEDED",
        output: { model_urls: { glb: "https://example.com/private?secret=1" } } })
      if (body.input.image_url !== "data:image/png;base64,aW1hZ2U=") return new Response(null, { status: 400 })
      if (body.action === "quote") return Response.json({ maxCredits: 150 })
      if (body.maxCredits !== 150 || req.headers.get("idempotency-key") !== "stable-id")
        return new Response(null, { status: 409 })
      return Response.json({ id, status: "PENDING" })
    },
  })
  const exec = async (...args: string[]) => {
    const proc = Bun.spawn(["bun", script, "meshy", ...args], {
      env: { ...process.env, HOME: home, OPEN_BOT_CONTROL_URL: server.url.origin,
        OPEN_BOT_LLM_TOKEN: "desktop", OPEN_BOT_LLM_URL: server.url.origin + "/llm/v1" },
      stdout: "pipe", stderr: "pipe",
    })
    return { out: await new Response(proc.stdout).text(), err: await new Response(proc.stderr).text(), code: await proc.exited }
  }
  try {
    const args = ["image-to-3d", "--input", JSON.stringify({ image_url: "@" + input })]
    expect((await exec("--help")).out).toContain("retexture")
    expect((await exec("delete", id)).code).toBe(1)
    expect((await exec("../balance")).code).toBe(1)
    expect((await exec(...args)).out).toContain("150")
    expect((await exec(...args, "--max-credits", "150", "--request-id", "stable-id")).out).toContain(id)
    const status = await exec("resume", id)
    expect(status.out).toContain("SUCCEEDED")
    expect(status.out).not.toContain("secret")
    expect((await exec("download", id, "-o", join(home, "mesh.glb"))).err).toContain("Unexpected asset host")
    expect(calls).toEqual(["quote", "create", "get", "get"])
  } finally {
    server.stop(true)
  }
})

test("direct Meshy uses only the personal key and downloads a self-contained GLB without credentials", async () => {
  const original = globalThis.fetch
  const home = mkdtempSync(join(tmpdir(), "gen-3d-mesh-local-"))
  const outfile = join(home, "owl.glb")
  const id = crypto.randomUUID()
  const asset = "https://assets.meshy.ai/mesh.glb"
  const bytes = Buffer.alloc(48, 32)
  bytes.write("glTF")
  bytes.writeUInt32LE(2, 4)
  bytes.writeUInt32LE(48, 8)
  bytes.writeUInt32LE(28, 12)
  bytes.write('JSON{"asset":{"version":"2.0"}}', 16)
  const calls: string[] = []
  globalThis.fetch = (async (url, init) => {
    const auth = new Headers(init?.headers).get("authorization")
    calls.push(String(url))
    if (String(url) === asset) {
      expect(auth).toBeNull()
      return new Response(bytes)
    }
    expect(auth).toBe("Bearer native")
    if (init?.method === "POST") {
      expect(JSON.parse(String(init.body)).texture_model).toBe("meshy-7")
      return Response.json({ id, status: "PENDING" })
    }
    return Response.json({ id, status: "SUCCEEDED", output: { model_urls: { glb: asset } } })
  }) as typeof fetch
  try {
    const { meshCommand } = await import("./seed/meshy")
    await meshCommand(["text-to-3d", "--direct", "--input", '{"prompt":"owl"}', "-o", outfile], "native")
    expect(calls).toEqual(["https://api.meshy.ai/openapi/v2/text-to-3d", "https://api.meshy.ai/openapi/v2/tasks/" + id, asset])
    expect(readFileSync(outfile)).toEqual(bytes)
  } finally {
    globalThis.fetch = original
  }
})
