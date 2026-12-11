// Builds an image-heavy conversation for scripts/bench-dashboard-load.ts on
// the signed-in account's own desktop, so the first-load benchmark measures
// what a thread with many embedded images really costs.
//
//   OB_BENCH_EMAIL=… OB_BENCH_PASSWORD=… bun scripts/bench-dashboard-fixture.ts \
//     --url https://open-bot.webcreas.com --container ob-oc-… [--count 60] [--per-turn 5]
//
// Writes `count` PNGs of screenshot-like sizes (mostly 100–500 KB, one in
// ten noisy and multi-megabyte, the spread of a real workspace), copies
// them into the desktop's ~/workspace/ob-bench/, then runs `count /
// per-turn` short model turns whose replies embed them. Prints the session
// id. Only ever run it against a dev account: the turns spend its tokens.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { deflateSync } from "node:zlib"

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
function arg(name: string, fallback: string): string {
  const index = process.argv.indexOf(`--${name}`)
  return index === -1 ? fallback : (process.argv[index + 1] ?? fallback)
}

const url = arg("url", "http://127.0.0.1:3005")
const container = arg("container", "")
const count = Number(arg("count", "60"))
const perTurn = Number(arg("per-turn", "5"))
const model = arg("model", "")
const target = new URL(url)

if (!container) {
  console.log("--container is the desktop container to copy the images into")
  process.exit(2)
}

const CRC_TABLE = new Int32Array(256).map((_, index) => {
  let crc = index
  for (let bit = 0; bit < 8; bit += 1)
    crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1
  return crc
})
function crc32(bytes: Uint8Array): number {
  let crc = -1
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  return (crc ^ -1) >>> 0
}

const WIDTH = 1920
const HEIGHT = 1200

function pngOf(kind: "ui" | "chart" | "photo", seed: number): Buffer {
  const raw = Buffer.alloc((WIDTH * 3 + 1) * HEIGHT)
  let state = (seed * 2654435761) >>> 0
  const random = () => {
    state = (state * 1664525 + 1013904223) >>> 0
    return state / 4294967296
  }
  const cards = Array.from({ length: 24 }, () => ({
    x: Math.floor(random() * (WIDTH - 300)),
    y: 80 + Math.floor(random() * (HEIGHT - 260)),
    w: 120 + Math.floor(random() * 260),
    h: 70 + Math.floor(random() * 160),
    color: [
      40 + Math.floor(random() * 180),
      40 + Math.floor(random() * 180),
      60 + Math.floor(random() * 180),
    ],
  }))
  const curve = Array.from({ length: WIDTH }, (_, x) =>
    Math.round(
      HEIGHT *
        (0.5 +
          0.22 * Math.sin(x / 90 + seed) +
          0.12 * Math.sin(x / 23 + seed / 3)),
    ),
  )
  let smooth = 128
  for (let y = 0; y < HEIGHT; y += 1) {
    const row = y * (WIDTH * 3 + 1)
    for (let x = 0; x < WIDTH; x += 1) {
      let r = 247
      let g = 249
      let b = 252
      if (y < 56) {
        r = 24
        g = 26
        b = 34
      }
      let textRow = false
      for (const card of cards) {
        if (
          y >= 56 &&
          x >= card.x &&
          x < card.x + card.w &&
          y >= card.y &&
          y < card.y + card.h
        ) {
          const inner = y - card.y < 14 || (y - card.y) % 22 < 6
          r = inner ? 235 : card.color[0]
          g = inner ? 238 : card.color[1]
          b = inner ? 242 : card.color[2]
          textRow = inner
        }
      }
      if (kind === "chart") {
        r = Math.round(230 + 20 * (y / HEIGHT))
        g = Math.round(235 + 15 * (x / WIDTH))
        b = 245
        if (Math.abs(y - (curve[x] ?? 0)) < 3) {
          r = 30
          g = 90
          b = 220
        }
      }
      if (kind === "photo") {
        smooth = (smooth * 7 + Math.round(random() * 255)) >> 3
        const grain = Math.round((random() - 0.5) * 70)
        r = Math.max(0, Math.min(255, smooth + grain))
        g = Math.max(0, Math.min(255, smooth + grain + 8))
        b = Math.max(0, Math.min(255, 200 - smooth / 3 + grain))
      } else if (textRow) {
        const grain = Math.round((random() - 0.5) * 60)
        r = Math.max(0, Math.min(255, r + grain))
        g = Math.max(0, Math.min(255, g + grain))
        b = Math.max(0, Math.min(255, b + grain))
      }
      const at = row + 1 + x * 3
      raw[at] = r
      raw[at + 1] = g
      raw[at + 2] = b
    }
  }
  const chunk = (type: string, body: Buffer) => {
    const out = Buffer.alloc(body.length + 12)
    out.write(type, 4, "ascii")
    body.copy(out, 8)
    out.writeUInt32BE(body.length, 0)
    const check = Buffer.alloc(4 + body.length)
    check.write(type, 0, "ascii")
    body.copy(check, 4)
    out.writeUInt32BE(crc32(check), body.length + 8)
    return out
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(WIDTH, 0)
  header.writeUInt32BE(HEIGHT, 4)
  header[8] = 8
  header[9] = 2
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw, { level: 6 })),
    chunk("IEND", Buffer.alloc(0)),
  ])
}

async function api(path: string, init: RequestInit, cookie: string) {
  const res = await fetch(`${target.origin}${path}`, {
    ...init,
    headers: {
      cookie,
      ...(init.body ? { "content-type": "application/json" } : {}),
    },
  })
  const body = (await res.json().catch(() => ({}))) as any
  if (!res.ok)
    throw new Error(
      `${path} → HTTP ${res.status} ${JSON.stringify(body).slice(0, 200)}`,
    )
  return body
}

if (import.meta.main) {
  const email = process.env.OB_BENCH_EMAIL
  const password = process.env.OB_BENCH_PASSWORD
  if (!email || !password) {
    console.log("give OB_BENCH_EMAIL + OB_BENCH_PASSWORD")
    process.exit(2)
  }
  const login = await fetch(`${target.origin}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password }),
  })
  if (!login.ok) throw new Error(`login failed: HTTP ${login.status}`)
  const cookie = (login.headers.getSetCookie?.()[0] ?? "").split(";")[0]

  const dir = mkdtempSync(join(tmpdir(), "ob-bench-images-"))
  const remote = "/home/agent/workspace/ob-bench"
  const sizes: number[] = []
  const started = Date.now()
  for (let index = 1; index <= count; index += 1) {
    const kind = index % 10 === 0 ? "photo" : index % 5 === 0 ? "chart" : "ui"
    const bytes = pngOf(kind, index)
    sizes.push(bytes.length)
    writeFileSync(join(dir, `${String(index).padStart(3, "0")}.png`), bytes)
  }
  Bun.spawnSync(["docker", "exec", container, "mkdir", "-p", remote])
  const copy = Bun.spawnSync([
    "docker",
    "cp",
    `${dir}/.`,
    `${container}:${remote}/`,
  ])
  rmSync(dir, { recursive: true, force: true })
  if (copy.exitCode !== 0)
    throw new Error(`docker cp failed: ${copy.stderr.toString()}`)
  // docker cp lands the files as root. Hand them to the desktop's own user:
  // the agent's tools must be able to change them, and removing the thread's
  // vault album with its sources must be able to delete them. A plain
  // `docker exec` runs as root in the desktop, so the user is named.
  const ownerOf = (flag: string) =>
    Bun.spawnSync(["docker", "exec", container, "id", flag, "agent"])
      .stdout.toString()
      .trim()
  const uid = ownerOf("-u")
  const gid = ownerOf("-g")
  if (!/^\d+$/.test(uid) || !/^\d+$/.test(gid))
    throw new Error(`the desktop has no agent user: ${uid}:${gid}`)
  const chown = Bun.spawnSync([
    "docker",
    "exec",
    "-u",
    "root",
    container,
    "chown",
    "-R",
    `${uid}:${gid}`,
    remote,
  ])
  if (chown.exitCode !== 0)
    throw new Error(
      `chown of the copied PNGs failed: ${chown.stderr.toString()}`,
    )
  sizes.sort((a, b) => a - b)
  console.log(
    `${count} PNGs in ${Date.now() - started} ms · median ${(sizes[count >> 1] / 1024).toFixed(0)} KB · max ${((sizes.at(-1) ?? 0) / 1048576).toFixed(1)} MB · total ${(sizes.reduce((s, n) => s + n, 0) / 1048576).toFixed(1)} MB`,
  )

  const me = (await api("/api/me", {}, cookie)) as {
    model?: { providerID: string; modelID: string }
  }
  const pick =
    model || (me.model ? `${me.model.providerID}/${me.model.modelID}` : "")
  if (!pick)
    throw new Error(
      "the account has no default model: pass --model provider/model",
    )
  const [providerID, modelID] = pick.split("/")
  const session = arg("session", "")
    ? ({ id: arg("session", "") } as { id: string })
    : ((await api(
        "/api/opencode/session",
        {
          method: "POST",
          body: JSON.stringify({ title: "bench image thread" }),
        },
        cookie,
      )) as { id: string })
  console.log(`session ${session.id} on ${pick}`)
  const firstTurn = Math.floor(Number(arg("from", "1")) - 1)
  for (let turn = firstTurn; turn * perTurn < count; turn += 1) {
    const first = turn * perTurn + 1
    const last = Math.min(count, first + perTurn - 1)
    const lines: string[] = []
    for (let index = first; index <= last; index += 1)
      lines.push(
        `![bench ${index}](${remote}/${String(index).padStart(3, "0")}.png)`,
      )
    const before = (await api(
      `/api/opencode/session/${encodeURIComponent(session.id)}/message?limit=5`,
      {},
      cookie,
    )) as { total: number }
    await api(
      `/api/opencode/session/${encodeURIComponent(session.id)}/prompt_async`,
      {
        method: "POST",
        body: JSON.stringify({
          model: { providerID, modelID },
          parts: [
            {
              type: "text",
              text: `Do not call any tools. Reply with exactly these ${lines.length} lines, in this order, with nothing else — no code fence, no commentary:\n${lines.join("\n")}`,
            },
          ],
        }),
      },
      cookie,
    )
    let page: any = null
    for (let wait = 0; wait < 90; wait += 1) {
      await sleep(2000)
      page = await api(
        `/api/opencode/session/${encodeURIComponent(session.id)}/message?limit=5`,
        {},
        cookie,
      )
      const newest = page.messages?.at(-1)
      if (
        page.total > before.total &&
        newest?.info?.role === "assistant" &&
        (newest.info.time?.completed || newest.info.error || newest.info.finish)
      )
        break
      page = null
    }
    if (!page) throw new Error(`turn ${turn + 1} never finished`)
    const newest = page.messages.at(-1) ?? { parts: [] }
    const embedded = (
      JSON.stringify(newest.parts).match(
        /\]\(\/home\/agent\/workspace\/ob-bench\/\d{3}\.png\)/g,
      ) ?? []
    ).length
    console.log(
      `turn ${turn + 1}: images ${first}–${last} · ${page.total} messages · ${embedded} embeds in the reply`,
    )
    if (!embedded) {
      console.log(
        `  no embed in the reply: ${JSON.stringify(newest.info.error ?? newest.parts?.[0]?.text).slice(0, 300)}`,
      )
      break
    }
  }
  console.log(`thread ${session.id}`)
}
