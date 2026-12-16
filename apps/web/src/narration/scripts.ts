import laya from "./laya.json"
import ero from "./ero.json"
import yuri from "./yuri.json"
import donny from "./donny.json"
import layaMale from "./laya.male.json"
import eroMale from "./ero.male.json"
import yuriMale from "./yuri.male.json"
import donnyMale from "./donny.male.json"

export type Cue = keyof typeof laya
export const scripts = {
  Laya: { female: laya, male: layaMale },
  Ero: { female: ero, male: eroMale },
  Yuri: { female: yuri, male: yuriMale },
  Donny: { female: donny, male: donnyMale },
} satisfies Record<string, Record<"female" | "male", typeof laya>>
export type Guide = keyof typeof scripts
export const guides = Object.keys(scripts) as Guide[]
