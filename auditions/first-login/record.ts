// Dry run by default. --generate assembles a separate set, reusing the auditions.
import { createHash } from "node:crypto"
import { constants, copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { parseTiming } from "../../apps/web/src/narration/timing"
import { guideName } from "../../packages/ai/src/guide-names"
import { generateClip, plan } from "../../scripts/generate-narration"
import original from "../interests/lines.json"
import professional from "../interests/professional-v2/lines.json"
import lines from "./lines.json"

const root = import.meta.dir
const takes = { ...original, ...professional }
const cues = ["preview", "profile", "occupation", "interests", "goals", "familiarity", "style", "more", "choice", "personalize"] as const
const jobs = plan(["--cue", "interests"]).jobs.flatMap(({ name, body }) => {
  const [id, variant] = name.split("/")
  const guide = Object.keys(lines).find(key => key.toLowerCase() === id)
  const lang = body.language
  if (!guide || (lang !== "fr" && lang !== "en")) throw Error(name)
  const speaker = guideName(guide, variant) as keyof typeof lines
  const take = takes[speaker]
  const source = join(root, "../interests", speaker in professional ? "professional-v2" : "", `${speaker}-${lang}`)
  return cues.map(cue => {
    const text = cue === "interests" ? take[lang] : lines[speaker][cue][lang === "en" ? 0 : 1]
    if (!text?.trim()) throw Error(`Missing ${speaker} ${cue} ${lang}`)
    const caption = text.replace(/<\/?(?:soft|slow|emphasis)>|\[(?:long-pause|pause|laugh|giggle|chuckle)\]/g, "").replace(/ +/g, " ").trim()
    if (/[<>\[\]]/.test(caption)) throw Error(`Unknown tag: ${text}`)
    return { name: `${speaker}/${cue}-${lang}`, body: { ...body, text, speed: take.speed }, caption,
      source: cue === "interests" ? source : null }
  })
})
if (jobs.length !== 160 || new Set(jobs.map(j => j.name)).size !== 160 || new Set(jobs.map(j => j.caption)).size !== 160) {
  throw Error("Expected 160 distinct clips")
}

const hash = (data: Buffer | string) => createHash("sha256").update(data).digest("hex")
type Clip = typeof jobs[number]
function check(job: Clip, base: string) {
  const metadata = JSON.parse(readFileSync(`${base}.json`, "utf8"))
  const phrases = parseTiming(metadata, job.caption)
  if (metadata.requestHash !== hash(JSON.stringify(job.body)) || metadata.audioHash !== hash(readFileSync(`${base}.mp3`)) ||
      phrases.map(p => p.text).join(" ") !== job.caption) throw Error(`Check recording and captions: ${base}`)
}

const pending = jobs.filter(job => {
  if (job.source) check(job, job.source)
  const base = join(root, job.name)
  if (!existsSync(`${base}.mp3`) && !existsSync(`${base}.json`)) return true
  check(job, base)
  return false
})
const paid = pending.filter(job => !job.source)
console.log(`Pending: ${paid.length} new (${paid.reduce((n,j) => n + j.body.text.length, 0)} characters), ${pending.length - paid.length} reused`)
if (process.argv.includes("--generate") && pending.length) {
  const key = process.env.XAI_API_KEY?.trim()
  if (paid.length && !key) throw Error("Missing XAI_API_KEY")
  for (const [index, job] of pending.entries()) {
    const base = join(root, job.name)
    if (job.source) {
      mkdirSync(dirname(base), { recursive: true })
      for (const ext of [".mp3", ".json"]) copyFileSync(job.source + ext, base + ext, constants.COPYFILE_EXCL)
    } else {
      for (let attempt = 0; ; attempt++) {
        try {
          await generateClip(job, key!, root)
          break
        } catch (error) {
          if (attempt >= 3 || !(error instanceof Error) || !/^xAI returned HTTP (429|5\d\d)$/.test(error.message)) throw error
          await Bun.sleep(5000 * 2 ** attempt)
        }
      }
    }
    check(job, base)
    if ((index + 1) % 20 === 0 || index + 1 === pending.length) console.log(`${index + 1}/${pending.length}: ${job.name}`)
  }
}
