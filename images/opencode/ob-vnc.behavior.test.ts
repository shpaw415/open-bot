// Behavioural harness for images/opencode/ob-vnc.sh (#240/#207/#244).
// Runs the REAL script with its hardcoded external touchpoints redirected to
// stubs: screen-heal, ob-chrome (hasFocus / activeElement / querySelector),
// vncdo, xdotool, xprop, xclip. The control flow under test is the script's.
import { describe, expect, test } from "bun:test"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const source = readFileSync(join(import.meta.dir, "ob-vnc.sh"), "utf8")

type Run = {
  code: number
  out: string
  err: string
  log: string
  calls: string[]
}

// Build a sandbox per scenario. `chrome` scripts the ob-chrome answers in
// call order (each entry is the --raw stdout for one call); the last entry
// repeats. Everything the script invokes is recorded in calls.log.
function sandbox(opts: {
  chrome: string[]
  pointer?: string
  xclip?: boolean
  windows?: Record<string, string>
  xdotoolLog?: boolean
  fileExists?: string[]
}) {
  const root = mkdtemp()
  const bin = join(root, "bin")
  const home = join(root, "home")
  const vnc = join(home, ".open-bot/vnc")
  mkdirSync(bin, { recursive: true })
  mkdirSync(vnc, { recursive: true })
  mkdirSync(join(home, ".open-bot/devtools/sess"), { recursive: true })
  writeFileSync(join(vnc, "sess"), "computer::5902\n")
  const calls = join(root, "calls.log")
  const stub = (name: string, body: string) => {
    const p = join(bin, name)
    writeFileSync(p, `#!/bin/sh\n${body}\n`)
    chmodSync(p, 0o755)
  }
  const log = (text: string) =>
    `printf '%s\\n' ${JSON.stringify(text)} >>${calls}`
  // ob-chrome: answer by the expression it is asked to eval
  const chromePath = join(root, "chrome.json")
  writeFileSync(chromePath, JSON.stringify(opts.chrome))
  stub(
    "ob-chrome",
    `printf 'ob-chrome %s\\n' "$*" >>${calls}
last=''
for a in "$@"; do last=$a; done
case "$*" in
  *hasFocus*) ans=$(cat ${join(root, "focus")} 2>/dev/null || echo true) ;;
  *activeElement*) idx=$(cat ${join(root, "active.idx")} 2>/dev/null || echo 0)
     ans=$(python3 -c "import json,sys; r=json.load(open('${chromePath}')); i=int(sys.argv[1]); print(r[min(i,len(r)-1)])" "$idx")
     echo $((idx+1)) >${join(root, "active.idx")} ;;
  *querySelector*) if [ -f ${join(root, "expect")} ]; then ans=$(cat ${join(root, "expect")}); else ans=false; fi ;;
  *) ans=null ;;
esac
printf '%s' "$ans"`,
  )
  writeFileSync(join(root, "focus"), "true\n")
  // vncdo: record, succeed unless a scenario says otherwise
  stub(
    "vncdo",
    `printf 'vncdo %s\\n' "$*" >>${calls}; [ ! -f ${join(root, "vnc.fail")} ]`,
  )
  // xdotool: record; getmouselocation from scenario
  stub(
    "xdotool",
    `printf 'xdotool %s\\n' "$*" >>${calls}
case "$1" in
  getmouselocation) printf '%s\\n' "${opts.pointer ?? "x:100 y:200 screen:0"}" ;;
  getdisplaygeometry) echo 1920 1200 ;;
  search) [ -f ${join(root, "windows")} ] && cat ${join(root, "windows")} ;;
  getwindowname) cat ${join(root, "name.$$")} 2>/dev/null || echo "Save File" ;;
  getactivewindow) cat ${join(root, "active")} 2>/dev/null || echo 0 ;;
  *) ;;
esac
exit 0`,
  )
  stub(
    "xprop",
    `printf 'xprop %s\\n' "$*" >>${calls}; echo 'WM_CLASS(STRING) = "chrome", "Google-chrome"'`,
  )
  stub("pkill", `printf 'pkill %s\\n' "$*" >>${calls}; exit 0`)
  stub("xclip", `printf 'xclip %s\\n' "$*" >>${calls}`)
  // test(1) is a shell builtin; `test -e PATH` must see scenario files, so
  // the harness passes real existing paths.
  void opts
  const script = join(root, "ob-vnc.sh")
  // redirect hardcoded paths
  writeFileSync(
    script,
    source
      .replaceAll("/opt/open-bot/screen-heal.sh", join(bin, "heal.sh"))
      .replaceAll("/home/agent/.open-bot", join(home, ".open-bot")),
  )
  chmodSync(script, 0o755)
  stub("heal.sh", "exit 0")
  return {
    root,
    calls,
    set(name: string, value: string) {
      writeFileSync(join(root, name), value)
    },
    run(args: string[], stdin = ""): Run {
      rmSync(calls, { force: true })
      writeFileSync(join(root, "active.idx"), "0\n")
      const proc = Bun.spawnSync(["sh", script, "--session", "sess", ...args], {
        stdout: "pipe",
        stderr: "pipe",
        stdin: Buffer.from(stdin),
        env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home },
      })
      return {
        code: proc.exitCode,
        out: new TextDecoder().decode(proc.stdout),
        err: new TextDecoder().decode(proc.stderr),
        // a usage error exits before any external runs: no log, no calls
        log: existsSync(calls) ? readFileSync(calls, "utf8") : "",
        calls: [],
      }
    },
  }
}
function mkdtemp() {
  return mkdtempSync(join(tmpdir(), "obvnc-"))
}

describe("drag receipt (#240)", () => {
  test("4-coordinate drag sends interpolated moves and prints a receipt", () => {
    const s = sandbox({ chrome: ["INPUT"] })
    const r = s.run(["drag", "100", "200", "200", "400"])
    expect(r.code).toBe(0)
    const receipt = JSON.parse(r.out)
    expect(receipt.dragged).toBe(true)
    expect(receipt.dispatch).toBe("acknowledged")
    expect(receipt.from).toEqual({ x: 100, y: 200 })
    expect(receipt.to).toEqual({ x: 200, y: 400 })
    expect(receipt.observed).toBe("unverified")
    expect(receipt.activeElement).toBe("INPUT")
    // the vncdo sequence: position, down, 8 interpolated moves, up
    const vnc = r.log.split("\n").find((l) => l.startsWith("vncdo ")) ?? ""
    const moves = vnc.match(/ move \d+ \d+/g) ?? []
    expect(moves).toHaveLength(9)
    expect(vnc).toContain("mousedown 1")
    expect(vnc.indexOf("mousedown 1")).toBeLessThan(vnc.lastIndexOf(" move "))
    expect(vnc.trim().endsWith("mouseup 1")).toBe(true)
    // the final move is the end point
    expect(vnc).toContain(" move 200 400")
    // an interpolated point (i=4 of 8 => halfway)
    expect(vnc).toContain(" move 150 300")
  })

  test("2-coordinate drag reads the real pointer position for from", () => {
    const s = sandbox({ chrome: ["BODY"], pointer: "x:40 y:60 screen:0" })
    const r = s.run(["drag", "140", "60"])
    expect(r.code).toBe(0)
    expect(JSON.parse(r.out).from).toEqual({ x: 40, y: 60 })
    expect(r.log).toContain("xdotool getmouselocation")
  })

  test("--expect met: observed names it, exit 0", () => {
    const s = sandbox({ chrome: ["BODY"] })
    s.set("expect", "true")
    const r = s.run([
      "drag",
      "100",
      "200",
      "200",
      "400",
      "--expect",
      "#resized",
    ])
    expect(r.code).toBe(0)
    const receipt = JSON.parse(r.out)
    expect(receipt.observed).toBe("expect met")
    expect(receipt.expect).toBe("#resized")
  })

  test("--expect unmet: sent but unverified, exit 2, never a bare success", () => {
    const s = sandbox({ chrome: ["BODY"] })
    s.set("expect", "false")
    const r = s.run([
      "drag",
      "100",
      "200",
      "200",
      "400",
      "--expect",
      "#resized",
    ])
    expect(r.code).toBe(2)
    const receipt = JSON.parse(r.out)
    expect(receipt.dragged).toBe(true)
    expect(receipt.observed).toBe("expect unmet")
    expect(receipt.hint).toContain("do not repeat")
    // the pointer sequence WAS sent (exactly once)
    expect(r.log.match(/vncdo /g)).toHaveLength(1)
  })

  test("--expect=SEL form and a leading flag both parse", () => {
    const s = sandbox({ chrome: ["BODY"] })
    s.set("expect", "false")
    expect(s.run(["drag", "--expect=#a", "1", "2", "3", "4"]).code).toBe(2)
    expect(s.run(["drag", "1", "2", "3", "4", "--expect=#a"]).code).toBe(2)
    expect(
      JSON.parse(s.run(["drag", "--expect=#a", "1", "2", "3", "4"]).out).expect,
    ).toBe("#a")
  })

  test("a dangling --expect and non-numeric coords are usage errors", () => {
    const s = sandbox({ chrome: ["BODY"] })
    expect(s.run(["drag", "1", "2", "3", "4", "--expect"]).code).toBe(1)
    expect(s.run(["drag", "1", "2", "x", "4"]).code).toBe(1)
    expect(s.run(["drag", "1", "2", "3"]).code).toBe(1)
  })

  test("an unfocused browser refuses the drag before sending anything", () => {
    const s = sandbox({ chrome: ["BODY"] })
    s.set("focus", "false\n")
    const r = s.run(["drag", "1", "2", "3", "4"])
    expect(r.code).toBe(3)
    expect(r.out).toContain("browser-window-not-focused")
    expect(r.log).not.toContain("vncdo")
  })
})

describe("key receipt (#240)", () => {
  test("a pure key sequence prints key, dispatched and activeElement", () => {
    const s = sandbox({ chrome: ["INPUT"] })
    const r = s.run(["key", "Left"])
    expect(r.code).toBe(0)
    // `key` names the token as dispatched (the normalized vncdo alias),
    // so the receipt is exactly what went down the wire.
    expect(JSON.parse(r.out)).toEqual({
      key: ["left"],
      dispatched: true,
      activeElement: "INPUT",
    })
    expect(r.log).toContain("xdotool key Left")
  })

  test("chords and keyup are listed in order, normalized for xdotool", () => {
    const s = sandbox({ chrome: ["BODY"] })
    const r = s.run(["key", "shift-Tab", "keyup", "shift"])
    const receipt = JSON.parse(r.out)
    expect(receipt.key).toEqual(["shift-tab", "shift"])
    expect(receipt.dispatched).toBe(true)
    // xdotool received the translated chord, modifier intact (#152)
    expect(r.log).toContain("xdotool key shift+Tab")
    expect(r.log).toContain("xdotool keyup shift")
  })

  test("mixed key+click sequences keep the click receipt shape", () => {
    const s = sandbox({ chrome: ["INPUT"] })
    const r = s.run(["move", "5", "5", "click", "1", "key", "a"])
    expect(r.code).toBe(0)
    const receipt = JSON.parse(r.out)
    expect(receipt.clicked).toBe(true)
    expect(receipt.key).toBeUndefined()
  })

  test("an unfocused browser refuses keys before sending anything", () => {
    const s = sandbox({ chrome: ["BODY"] })
    s.set("focus", "false\n")
    const r = s.run(["key", "Left"])
    expect(r.code).toBe(3)
    expect(r.log).not.toMatch(/xdotool key|vncdo/)
  })
})
