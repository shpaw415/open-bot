// bun scripts/generate-narration.ts --help
import { createHash, randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { parseArgs } from "node:util"
import { scripts } from "../apps/web/src/narration/scripts"

const output = join(import.meta.dir, "../apps/web/public/narration")
const profiles = {
  laya: { lines: scripts.Laya, female: "ara", male: "leo", speed: 0.95 },
  ero: { lines: scripts.Ero, female: "eve", male: "rex", speed: 1 },
  yuri: { lines: scripts.Yuri, female: "eve", male: "leo", speed: 1 },
  donny: { lines: scripts.Donny, female: "ara", male: "rex", speed: 1.03 },
}

const help = `bun scripts/generate-narration.ts [options]
  --guide laya|ero|yuri|donny  --variant female|male  --lang en|fr  --cue welcome|name|...
  --generate   Send paid requests to xAI using XAI_API_KEY (default: offline preview)
  --force      Replace selected existing recordings (default: skip existing pairs)
  --help       Show usage
Omitted filters select all. Override a voice with XAI_VOICE_LAYA_FEMALE, etc.
Audition: bun scripts/generate-narration.ts --cue welcome --lang en --generate
Full set: bun scripts/generate-narration.ts --generate`

export function plan(args: string[], env = process.env) {
  const { values } = parseArgs({ args, options: {
    guide: { type: "string" }, variant: { type: "string" }, lang: { type: "string" },
    cue: { type: "string" }, generate: { type: "boolean" }, force: { type: "boolean" },
  } })
  const jobs = []
  for (const [guide, profile] of Object.entries(profiles)) {
    if (values.guide !== undefined && values.guide !== guide) continue
    for (const variant of ["female", "male"] as const) {
      if (values.variant !== undefined && values.variant !== variant) continue
      const voice_id = env[`XAI_VOICE_${guide}_${variant}`.toUpperCase()] ?? profile[variant]
      if (!voice_id.trim()) throw Error(`Empty voice ID for ${guide}/${variant}`)
      for (const [cue, lines] of Object.entries(profile.lines[variant])) {
        if (values.cue !== undefined && values.cue !== cue) continue
        if (!/^[a-z][a-z-]*$/.test(cue)) throw Error("Invalid cue name")
        for (const language of ["en", "fr"]) {
          if (values.lang !== undefined && values.lang !== language) continue
          const text = lines[language === "en" ? 0 : 1]
          if (!text?.trim() || text.length > 60000) throw Error(`Invalid script for ${guide}/${cue}-${language}`)
          const body = { text, voice_id, language, speed: profile.speed, with_timestamps: true,
            output_format: { codec: "mp3", sample_rate: 44100, bit_rate: 192000 } }
          jobs.push({ name: `${guide}/${variant}/${cue}-${language}`, body })
        }
      }
    }
  }
  if (!jobs.length) throw Error("No matching recordings. Check filters with --help.")
  return { jobs, generate: values.generate, force: values.force }
}

const digest = (data: string | Buffer) => createHash("sha256").update(data).digest("hex")
type Job = ReturnType<typeof plan>["jobs"][number]

function current(root: string, job: Job) {
  const base = join(root, job.name)
  if (!existsSync(`${base}.mp3`) || !existsSync(`${base}.json`)) return false
  try {
    const info = JSON.parse(readFileSync(`${base}.json`, "utf8"))
    return info.requestHash === digest(JSON.stringify(job.body)) &&
      info.audioHash === digest(readFileSync(`${base}.mp3`))
  } catch { return false }
}

export async function generateClip(job: Job, key: string, root: string, request = fetch) {
  const body = JSON.stringify(job.body)
  const response = await request("https://api.x.ai/v1/tts", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(120000),
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body,
  })
  if (!response.ok) throw Error(`xAI returned HTTP ${response.status}`)
  const { audio, audio_timestamps, duration } = await response.json()
  const bytes = Buffer.from(typeof audio === "string" ? audio : "", "base64")
  const { graph_chars, graph_times } = audio_timestamps ?? {}
  if (bytes.length < 128 || !(bytes.toString("ascii", 0, 3) === "ID3" ||
      (bytes[0] === 255 && (bytes[1]! & 0xe0) === 0xe0))) throw Error("Invalid MP3 response")
  if (!Number.isFinite(duration) || duration <= 0 || !Array.isArray(graph_chars) ||
      !graph_chars.length || !Array.isArray(graph_times) || graph_chars.length !== graph_times.length ||
      graph_times.some(t => !Array.isArray(t) || t.length !== 2 || !t.every(Number.isFinite) || t[0] > t[1])) {
    throw Error("Invalid xAI timestamps")
  }
  const base = join(root, job.name)
  const tmp = `${base}.${randomUUID()}`
  mkdirSync(dirname(base), { recursive: true })
  try {
    writeFileSync(`${tmp}.mp3`, bytes)
    writeFileSync(`${tmp}.json`, JSON.stringify({ duration, audio_timestamps,
      requestHash: digest(body), audioHash: digest(bytes) }))
    renameSync(`${tmp}.mp3`, `${base}.mp3`)
    renameSync(`${tmp}.json`, `${base}.json`)
  } finally {
    rmSync(`${tmp}.mp3`, { force: true })
    rmSync(`${tmp}.json`, { force: true })
  }
}

export async function run(args: string[], root = output, env = process.env, request = fetch) {
  if (args.includes("--help")) return console.log(help)
  const { jobs, generate, force } = plan(args, env)
  const pending = jobs.filter(job => force || !current(root, job))
  const chars = pending.reduce((n, job) => n + Array.from(job.body.text).length, 0)
  console.log(`${generate ? "Generate" : "Dry run"}: ${pending.length}/${jobs.length} clips, ${chars} input characters. Output: ${root}`)
  if (!generate || !pending.length) return
  const key = env.XAI_API_KEY?.trim()
  if (!key) throw Error("Set XAI_API_KEY to generate recordings.")
  for (const [index, job] of pending.entries()) {
    console.log(`[${index + 1}/${pending.length}] ${job.name}`)
    await generateClip(job, key, root, request)
  }
}

if (import.meta.main) run(process.argv.slice(2)).catch(error => {
  console.error(error.message)
  process.exitCode = 1
})
