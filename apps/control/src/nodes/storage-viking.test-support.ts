import { expect } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type Db, openDatabase } from "@open-bot/db"
import { vikingConfig } from "../docker"
import { userKey } from "../env"
import { sha256 } from "../passwords"
import { ensureVikingUser, vikingUserKey } from "../viking-user"
import { account, personalMemory } from "./event-test-support"
import {
  handoffSearch,
  matchesHandoffMemory,
  handoffUri as uri,
} from "./memory"
import { docker } from "./ssh-test-support"

export const embedding = {
  model: "text-embedding-3-small",
  dimension: 1536,
  provider: "openai",
}

// Local OpenAI-compatible fixture. Only OpenViking handles storage and search.
async function model(req: Request) {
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
        vector[String(text).includes(handoffSearch.query) ? 1 : 0] = 1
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
  const marker = `${handoffSearch.query} ${crypto.randomUUID()}`
  await withVikingFixture(
    desktop,
    join(source, "..", "..", "ov.conf"),
    false,
    async (boot) => {
      await boot(source, (url) => checkPersonal(url, key, owner, marker, true))
      copy()
      await boot(target, (url) => checkPersonal(url, key, owner, marker, false))
    },
  )
}

export async function withSharedViking(
  run: (baseUrl: string, key: string) => Promise<void>,
) {
  const dir = mkdtempSync(join(tmpdir(), "ob-team-viking-"))
  const db = openDatabase(":memory:")
  try {
    const key = crypto.randomUUID()
    account(db, "fixture")
    personalMemory(db, "fixture", key)
    const desktop = db.desktop("fixture")
    if (!desktop) throw Error("Missing test desktop")
    const data = join(dir, "data")
    mkdirSync(data)
    await withVikingFixture(desktop, join(dir, "ov.conf"), true, (boot) =>
      boot(data, (url) => run(url, key)),
    )
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

type Boot = (dir: string, run: (url: string) => Promise<void>) => Promise<void>

export async function withVikingFixture(
  desktop: Parameters<typeof vikingConfig>[0],
  configPath: string,
  shared: boolean,
  exercise: (boot: Boot) => Promise<void>,
) {
  const image = process.env.TEST_NODE_VIKING_IMAGE
  if (!image || !/^sha256:[a-f0-9]{64}$/.test(image))
    throw Error("Pin the OpenViking image")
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
      fetch: model,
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
      if (shared) config.server.auth_mode = "trusted"
      writeFileSync(configPath, JSON.stringify(config), {
        mode: 0o600,
        flag: "wx",
      })
      await exercise((dir, run) =>
        boot({ image, network, configPath }, dir, run),
      )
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
  }: {
    image: string
    network: string
    configPath: string
  },
  dir: string,
  run: (url: string) => Promise<void>,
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
    await run(url)
    docker("stop", "-t", "10", id)
    expect(["0", "143"]).toContain(
      docker("inspect", "-f", "{{.State.ExitCode}}", id),
    )
  } finally {
    docker("rm", "-f", "-v", id)
  }
}

async function checkPersonal(
  url: string,
  key: string,
  owner: string,
  marker: string,
  seed: boolean,
) {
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
  const found = await api("search/find", handoffSearch)
  expect(
    matchesHandoffMemory({ status: "ok", result: found }, sha256(marker), [
      key,
      vikingUserKey(key),
    ]),
  ).toBe(true)
  expect(await api(`content/read?uri=${encodeURIComponent(uri)}`)).toContain(
    marker,
  )
}
