import { cpSync } from "node:fs"
import { resolve } from "node:path"
import lines from "../../../auditions/first-login/lines.json"

const dest = process.argv[2]
if (dest !== "public" && dest !== "dist") throw Error("Expected public or dist")
const web = resolve(import.meta.dir, "..")
for (const speaker of Object.keys(lines)) {
  cpSync(resolve(web, "../../auditions/first-login", speaker), resolve(web, dest, "first-login", speaker), { recursive: true })
}
if (dest === "dist") cpSync(resolve(web, "public/narration"), resolve(web, "dist/narration"), { recursive: true })
