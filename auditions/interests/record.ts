import { existsSync } from "node:fs"
import { generateClip, plan } from "../../scripts/generate-narration"
import { guideName } from "../../packages/ai/src/guide-names"
import lines from "./lines.json"
import professional from "./professional-v2/lines.json"

const retake = process.argv.includes("--professional-v2")
const root = retake ? `${import.meta.dir}/professional-v2` : import.meta.dir
const filters = retake ? ["--guide", "ero"] : []
const jobs = plan(["--cue", "interests", ...filters]).jobs.map(({ name, body }) => {
  const [id, variant] = name.split("/")
  const guide = Object.keys(lines).find(key => key.toLowerCase() === id)
  if (!guide || (body.language !== "en" && body.language !== "fr")) throw Error(name)
  const speaker = guideName(guide, variant)
  const script = retake ? professional[speaker as keyof typeof professional] : lines[speaker as keyof typeof lines]
  const text = script[body.language]
  return { name: `${speaker}-${body.language}`, body: { ...body, text, speed: script.speed } }
})
const expected = retake ? 4 : 16
if (new Set(jobs.map(job => job.name)).size !== expected || new Set(jobs.map(job => job.body.text)).size !== expected) {
  throw Error(`Expected ${expected} distinct auditions`)
}

const record = process.argv.includes("--generate")
const key = process.env.XAI_API_KEY?.trim()
if (record && !key) throw Error("Missing XAI_API_KEY")
for (const job of jobs) {
  const base = `${root}/${job.name}`
  if (existsSync(`${base}.mp3`) || existsSync(`${base}.json`)) continue
  console.log(job.name, job.body.voice_id, job.body.speed)
  if (record) await generateClip(job, key!, root)
}
