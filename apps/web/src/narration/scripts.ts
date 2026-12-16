import laya from "./laya.json"
import ero from "./ero.json"
import yuri from "./yuri.json"
import donny from "./donny.json"
import layaMale from "./laya.male.json"
import eroMale from "./ero.male.json"
import yuriMale from "./yuri.male.json"
import donnyMale from "./donny.male.json"
import { firstLogin } from "./first-login"

function pair(guide: keyof typeof firstLogin, female: typeof laya, male: typeof laya) {
  return {
    female: { ...female, ...firstLogin[guide] },
    male: { ...male, ...firstLogin[guide] },
  }
}

export const scripts = {
  Laya: pair("Laya", laya, layaMale),
  Ero: pair("Ero", ero, eroMale),
  Yuri: pair("Yuri", yuri, yuriMale),
  Donny: pair("Donny", donny, donnyMale),
}
export type Cue = keyof typeof scripts.Laya.female
export type Guide = keyof typeof scripts
export const guides = Object.keys(scripts) as Guide[]
