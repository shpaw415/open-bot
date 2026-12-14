import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"

const dir = import.meta.dir

function text(path: string) {
  return readFileSync(join(dir, path), "utf8")
}

test("defringe clears a white halo and keeps interior white", async () => {
  const proc = Bun.spawn(["python3", join(dir, "defringe.py"), "--self-test"], {
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  expect(stderr).toBe("")
  expect(stdout.trim()).toBe("ok")
  expect(code).toBe(0)
})

test("desktop learning uses the experience CLI instead of generating skills", () => {
  const entrypoint = text("entrypoint.sh")
  const agents = text("seed/AGENTS.md")
  const prompt = text("seed/opencode.json")
  expect(entrypoint).toContain("for skill_dir in /opt/open-bot/seed/skills/*/")
  expect(agents).toContain("load the `experience` skill")
  expect(JSON.parse(prompt).agent.build.prompt).toContain("experience skill")
  expect(text("seed/skills/experience/SKILL.md")).not.toContain("ob-skill save")
  expect(text("Dockerfile")).toContain("/usr/local/bin/ob-experience")
  expect(text("seed/skills/gen-image/SKILL.md")).toContain("--cutout")
  expect(text("Dockerfile")).toContain("python3-pil")
  expect(text("Dockerfile")).toContain(
    "ln -sf /opt/open-bot/defringe.py /usr/local/bin/defringe",
  )
})
