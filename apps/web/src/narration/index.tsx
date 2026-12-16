import { createContext, useContext, useEffect, useState } from "react"
import { scripts, type Guide, type Cue } from "./scripts"
import type { AmbientBed } from "../setup-ambient"
import { captionAt, parseTiming } from "./timing"
import { guideName } from "../../../../packages/ai/src/guide-names"
import firstLogin from "../../../../auditions/first-login/lines.json"
import interests from "../../../../auditions/interests/lines.json"
import professional from "../../../../auditions/interests/professional-v2/lines.json"

const selectedInterests = { ...interests, ...professional }

export { guides, type Guide, type Cue } from "./scripts"
export type Narrator = { guide: Guide; variant: "female" | "male" }
export const Narration = createContext<Narrator & {
  lang: "en" | "fr"; enabled: boolean; sound: {current: AmbientBed | null}
}>({guide:"Laya",variant:"female",lang:"en",enabled:false,sound:{current:null}})

export function line({guide,variant}: Narrator, lang: "en" | "fr", cue: Cue) {
  const speaker = guideName(guide, variant)
  const revised = cue === "interests" ? selectedInterests[speaker][lang] :
    firstLogin[speaker][cue as keyof typeof firstLogin.Laya]?.[lang === "fr" ? 1 : 0]
  const text = revised ?? scripts[guide][variant][cue][lang === "fr" ? 1 : 0]!
  return {
    caption: text.replace(/<\/?(?:soft|slow|emphasis)>|\[(?:long-pause|pause|laugh|giggle|chuckle)\]/g, "").replace(/ +/g, " ").trim(),
    path: revised ? `/first-login/${speaker}/${cue}-${lang}.mp3` : `/narration/${guide.toLowerCase()}/${variant}/${cue}-${lang}.mp3`,
  }
}

export function playLine(
  sound: AmbientBed,
  {path, caption}: ReturnType<typeof line>,
  show: (text: string) => void,
  end: () => void,
  fail: () => void,
) {
  const audio = new Audio(path)
  const controller = new AbortController()
  let phrases: ReturnType<typeof parseTiming> = []
  let previous = caption
  const sync = (time: number) => {
    const text = captionAt(phrases, time) || phrases[0]?.text || caption
    if (text !== previous) show(text)
    previous = text
  }
  // Start audio inside the user gesture. Timing is optional and may arrive later.
  sound.play(audio, end, fail, sync, () => {
    controller.abort()
    show(caption)
  })
  void fetch(path.replace(/\.mp3$/, ".json"), {signal: controller.signal})
    .then(response => response.ok ? response.json() : null)
    .then(data => {
      if (controller.signal.aborted) return
      phrases = parseTiming(data, caption)
      sync(audio.currentTime)
    })
    .catch(() => { /* Leave the complete caption visible. */ })
}

export function CueLine({cue, delay = 0, next}: {cue: Cue; delay?: number; next?: Cue}) {
  const context = useContext(Narration)
  const {enabled, sound, lang} = context
  const [finished, setFinished] = useState("")
  const first = line(context, lang, cue)
  const {path, caption} = next && finished === first.path ? line(context,lang,next) : first
  const [missing, setMissing] = useState("")
  const [active, setActive] = useState<{path:string; text:string}>()
  useEffect(() => {
    if (!enabled) return
    const timer = window.setTimeout(() => {
      if (!sound.current) return
      setMissing("")
      playLine(sound.current, {path, caption}, text => setActive({path, text}),
        () => { if (next && path === first.path) setFinished(path) }, () => setMissing(path))
    }, delay)
    return () => {
      window.clearTimeout(timer)
      sound.current?.stopVoice()
    }
  }, [enabled, sound, path, caption, delay, next, first.path])
  return <p className="ly-note" data-narration={path}>{enabled && active?.path === path ? active.text : caption}{enabled && missing === path &&
    <small> · {lang === "fr" ? "Audio indisponible" : "Audio unavailable"}</small>}</p>
}
