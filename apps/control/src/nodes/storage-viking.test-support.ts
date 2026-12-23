import { expect } from "bun:test"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import type { Db } from "@open-bot/db"
import { vikingConfig } from "../docker"
import { userKey } from "../env"
import { ensureVikingUser, vikingUserKey } from "../viking-user"
import { account } from "./event-test-support"
import { docker } from "./ssh-test-support"

export const embedding = {
  model: "text-embedding-3-small",
  dimension: 1536,
  provider: "openai",
}
const root = "viking://user/agent/memories/"
const uri = `${root}preferences/cold-move.md`

// Local OpenAI-compatible fixture. Only OpenViking handles storage and search.
async function model(req: Request, marker: string) {
  const data = await req.json()
  if (new URL(req.url).pathname === "/v1/embeddings") {
    const inputs =
      Array.isArray(data.input) && typeof data.input[0] === "string"
        ? data.input
        : [data.input]
    return Response.json({
      object: "list",
      model: data.model,
      data: inputs.map((text: unknown, index: number) => {
        const vector = new Float32Array(embedding.dimension)
        vector[String(text).includes(marker) ? 1 : 0] = 1
        return {
          index,
          object: "embedding",
          embedding:
            data.encoding_format === "base64"
              ? Buffer.from(vector.buffer).toString("base64")
              : Array.from(vector),
        }
      }),
      usage: { prompt_tokens: 1, total_tokens: 1 },
    })
  }
  return Response.json({
    id: "local",
    model: data.model,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: "{}" },
        finish_reason: "stop",
      },
    ],
    usage: { total_tokens: 1, prompt_tokens: 1, completion_tokens: 0 },
  })
}

export async function exerciseMemory(
  db: Db,
  source: string,
  target: string,
  copy: () => void,
) {
  const image = process.env.TEST_NODE_VIKING_IMAGE
  if (!image || !/^sha256:[a-f0-9]{64}$/.test(image))
    throw Error("Pin the OpenViking image")
  const key = crypto.randomUUID()
  const owner = "alice"
  account(db, owner)
  db.ensureDesktop({
    userId: owner,
    llmToken: "unused",
    opencodePassword: "unused",
    vikingKey: key,
    selectedProvider: null,
    selectedModel: null,
    thinkingEffort: null,
    lastActiveAt: Date.now(),
  })
  const desktop = db.desktop(owner)
  if (!desktop) throw Error("Missing desktop")
  const marker = `cold move ${crypto.randomUUID()}`
  const network = docker(
    "network",
    "create",
    "--internal",
    `ob-storage-${crypto.randomUUID()}`,
  )
  try {
    const host = docker(
      "network",
      "inspect",
      "-f",
      "{{(index .IPAM.Config 0).Gateway}}",
      network,
    )
    const server = Bun.serve({
      hostname: host,
      port: 0,
      fetch: (req) => model(req, marker),
    })
    try {
      const baseURL = `http://${host}:${server.port}/v1`
      const config = vikingConfig(
        desktop,
        {
          baseURL,
          apiKey: "fixture",
          embedProvider: "openai",
          embedAccountId: "",
          embedModel: embedding.model,
          embedDimension: embedding.dimension,
          vlmModel: "gpt-4o-mini",
          vlmSource: "custom",
          vlmProvider: "",
        },
        {
          backend: "openai",
          model: "gpt-4o-mini",
          apiBase: baseURL,
          apiKey: "fixture",
        },
      )
      const configPath = join(source, "..", "..", "ov.conf")
      writeFileSync(configPath, JSON.stringify(config), {
        mode: 0o600,
        flag: "wx",
      })
      const options = { image, network, configPath, key, owner, marker }
      await boot(options, source, true)
      copy()
      await boot(options, target, false)
    } finally {
      server.stop(true)
    }
  } finally {
    docker("network", "rm", network)
  }
}

async function boot(
  {
    image,
    network,
    configPath,
    key,
    owner,
    marker,
  }: {
    image: string
    network: string
    configPath: string
    key: string
    owner: string
    marker: string
  },
  dir: string,
  seed: boolean,
) {
  const id = docker(
    "create",
    "--pull",
    "never",
    "--network",
    network,
    "--user",
    `${process.getuid?.()}:${process.getgid?.()}`,
    "--memory",
    "2g",
    "--cpus",
    "2",
    "--workdir",
    "/tmp",
    "-e",
    "HOME=/tmp",
    "--entrypoint",
    "openviking-server",
    "-e",
    "OPENVIKING_CONFIG_FILE=/tmp/ov.conf",
    "--mount",
    `type=bind,src=${configPath},dst=/tmp/ov.conf,readonly`,
    "--mount",
    `type=bind,src=${dir},dst=/data`,
    image,
    "--host",
    "0.0.0.0",
    "--port",
    "1933",
  )
  try {
    docker("start", id)
    const ip = docker(
      "inspect",
      "-f",
      "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}",
      id,
    )
    const url = `http://${ip}:1933`
    const deadline = Date.now() + 45000
    while (
      !(await fetch(`${url}/health`, {
        signal: AbortSignal.timeout(1500),
      }).then(
        (r) => r.ok,
        () => false,
      ))
    ) {
      if (
        Date.now() > deadline ||
        docker("inspect", "-f", "{{.State.Running}}", id) !== "true"
      )
        throw Error("OpenViking failed to start")
      await Bun.sleep(500)
    }
    async function api(path: string, body?: object) {
      const res = await fetch(`${url}/api/v1/${path}`, {
        redirect: "error",
        method: body ? "POST" : "GET",
        headers: {
          "x-api-key": vikingUserKey(key),
          "x-openviking-actor-peer": `user-${userKey(owner)}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(12000),
      })
      const json = await res.json()
      if (!res.ok || json.status !== "ok")
        throw Error(`OpenViking request failed ${path} ${res.status}`)
      return json.result
    }
    if (seed) {
      await ensureVikingUser(url, key)
      await api("content/write", {
        uri,
        content: marker,
        mode: "create",
        wait: true,
      })
    }
    const denied = await fetch(
      `${url}/api/v1/content/read?uri=${encodeURIComponent(uri)}`,
      {
        headers: { "x-api-key": vikingUserKey(crypto.randomUUID()) },
        redirect: "error",
        signal: AbortSignal.timeout(5000),
      },
    )
    await denied.body?.cancel()
    expect([401, 403]).toContain(denied.status)
    const found = await api("search/find", {
      query: marker,
      target_uri: root,
      limit: 6,
    })

    expect(
      found.memories.some(
        (row: { uri: string; abstract: string }) =>
          row.uri === uri && row.abstract === marker,
      ),
    ).toBe(true)
    expect(await api(`content/read?uri=${encodeURIComponent(uri)}`)).toContain(
      marker,
    )
    docker("stop", "-t", "10", id)
    expect(["0", "143"]).toContain(
      docker("inspect", "-f", "{{.State.ExitCode}}", id),
    )
  } finally {
    docker("rm", "-f", "-v", id)
  }
}
