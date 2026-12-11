import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"

const seed = join(import.meta.dir, "seed")
const agents = readFileSync(join(seed, "AGENTS.md"), "utf8")
const council = readFileSync(join(seed, "skills/council/SKILL.md"), "utf8")

test("coordination state is taught as not memory, in the rule and where scopes are assigned (#196)", () => {
  const memory = agents.slice(
    agents.indexOf("## Memory"),
    agents.indexOf("## Safety"),
  )
  expect(memory).toContain("Coordination state is not memory")
  expect(memory).toContain("never save it with `openviking_remember`")
  // What is saved is a completed outcome, and it says what it closes.
  expect(memory).toContain("Save who owns what only as a completed outcome")
  expect(memory).toContain(
    "before following one, check the council and the files",
  )
  // The rule lives where the scope is assigned too: the brief marks it as
  // held until the council closes.
  expect(council).toMatch(
    /exclusive set of files\/crates\) per member — held\s+until this council closes, never saved as memory/,
  )
  // And closing is where it is released.
  expect(council).toMatch(
    /Close the team when the work is done:[\s\S]{0,160}record the completed\s+outcome[\s\S]{0,200}if one was saved, say it is released/,
  )
})
