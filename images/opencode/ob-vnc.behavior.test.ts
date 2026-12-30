// Behavioural harness for images/opencode/ob-vnc.sh (#240/#207/#244).
// Runs the REAL script with its hardcoded external touchpoints redirected to
// stubs: screen-heal, ob-chrome (hasFocus / activeElement / querySelector),
// vncdo, xdotool, xclip. The control flow under test is the script's.
import { afterEach, describe, expect, test } from "bun:test"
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
  // focused-editable value lengths, in probe order (the last repeats)
  lengths?: (number | string)[]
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
  mkdirSync(join(home, ".open-bot/cdp"))
  writeFileSync(join(home, ".open-bot/cdp/sess"), "9224\n")
  mkdirSync(join(root, "screens/sess"), { recursive: true })
  writeFileSync(join(root, "screens/sess/display"), "2\n")
  const calls = join(root, "calls.log")
  const lengthsPath = join(root, "lengths.json")
  writeFileSync(lengthsPath, JSON.stringify(opts.lengths ?? []))
  const stub = (name: string, body: string) => {
    const p = join(bin, name)
    writeFileSync(p, `#!/bin/sh\n${body}\n`)
    chmodSync(p, 0o755)
  }
  // ob-chrome: answer by the expression it is asked to eval
  const chromePath = join(root, "chrome.json")
  writeFileSync(chromePath, JSON.stringify(opts.chrome))
  stub(
    "ob-chrome",
    `printf 'ob-chrome %s\\n' "$*" >>${calls}
last=''
for a in "$@"; do last=$a; done
case "$*" in
  *AbortController*) ans=1 ;;
  *__obRoute*) ans=2 ;;
  *hasFocus*) ans=$(cat ${join(root, "focus")} 2>/dev/null || echo true) ;;
  *"String(el.value"*) idx=$(cat ${join(root, "len.idx")} 2>/dev/null || echo 0)
     ans=$(python3 -c "import json,sys; r=json.load(open('${join(root, "lengths.json")}')); i=int(sys.argv[1]); print(r[min(i,len(r)-1)])" "$idx")
     echo $((idx+1)) >${join(root, "len.idx")} ;;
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
    `printf 'vncdo %s\\n' "$*" >>${calls}
if [ -f vnc.fail ]; then cat vnc.fail >&2; exit 7; fi`,
  )
  // xdotool: record; getmouselocation from scenario
  stub(
    "xdotool",
    `printf 'xdotool %s\\n' "$*" >>${calls}
[ "$DISPLAY" = :2 ] || exit 99
if [ "$1" = getdisplaygeometry ] && [ -f takeover ]; then touch ${vnc}/sess.hold; fi
if [ "$1" = mousemove ] && [ -f mousefail ]; then exit 8; fi
# the id / key name is always the LAST argument, whatever flags precede it
for a in "$@"; do last=$a; done
case "$1" in
  type) if [ "$last" = - ]; then cat >typed; fi ;;
  getmouselocation) printf '%s\\n' "${opts.pointer ?? "x:100 y:200 screen:0"}" ;;
  getdisplaygeometry) if [ -f ${join(root, "geo.fail")} ]; then exit 1; fi; echo 1920 1200 ;;
  search) if [ -f ${join(root, "closed")} ]; then grep -vx 4242 ${join(root, "windows")}; else cat ${join(root, "windows")}; fi ;;
  getwindowname) f=${join(root, "name.$last")}; [ -f "$f" ] && cat "$f" || echo "Untitled" ;;
  getactivewindow) cat ${join(root, "active")} 2>/dev/null || echo 111 ;;
  windowactivate) [ -f ${join(root, "noactivate")} ] || echo "$last" >${join(root, "active")} ;;
  key) if [ -f ${join(root, "keyfail")} ]; then exit 1; fi
      if [ "$last" = Return ] && [ -f ${join(root, "closes")} ]; then : >${join(root, "closed")}; fi
     # a scenario may have the "download" land on Return
     if [ "$last" = Return ] && [ -f ${join(root, "writes")} ]; then printf 'x' >"$(cat ${join(root, "writes")})"; fi ;;
  *) ;;
esac
exit 0`,
  )
  stub("pkill", `printf 'pkill %s\\n' "$*" >>${calls}; exit 0`)
  stub("pgrep", "exit 1")
  stub(
    "xclip",
    `printf 'xclip %s\\n' "$*" >>${calls}; cat >clipboard; [ ! -f clipfail ]`,
  )
  // test(1) is a shell builtin; `test -e PATH` must see scenario files, so
  // the harness passes real existing paths.
  const script = join(root, "ob-vnc.sh")
  // redirect hardcoded paths
  writeFileSync(
    script,
    source
      .replaceAll("/run/open-bot/screens", join(root, "screens"))
      .replaceAll(". /opt/open-bot/screen-guard.sh", join(bin, "heal.sh"))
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
      rmSync(join(root, "closed"), { force: true })
      rmSync(join(root, "active"), { force: true })
      writeFileSync(join(root, "active.idx"), "0\n")
      writeFileSync(join(root, "len.idx"), "0\n")
      const proc = Bun.spawnSync(["sh", script, "--session", "sess", ...args], {
        cwd: root,
        stdout: "pipe",
        stderr: "pipe",
        stdin: Buffer.from(stdin),
        env: {
          PATH: `${bin}:/usr/bin:/bin`,
          HOME: home,
          TMPDIR: root,
          // the real chooser-close wait is 5 s; the stubs answer at once
          OB_VNC_DIALOG_WAIT_MS: "600",
        },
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
const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true })
})
function mkdtemp() {
  const root = mkdtempSync(join(tmpdir(), "obvnc-"))
  roots.push(root)
  return root
}

describe("native dispatch boundaries", () => {
  const click = ["move", "10", "20", "click", "1"]
  test("mixed Shift+Tab survives; a failed key stops without replay", () => {
    const s = sandbox({ chrome: ["INPUT"] })
    const args = [...click, "key", "Shift+Tab", "type", "after"]
    const r = s.run(args)
    expect(r.code).toBe(0)
    expect(r.log).toContain("click 1\nxdotool key shift+Tab\nxdotool type")
    expect(r.log).not.toContain("vncdo")
    s.set("keyfail", "1")
    const failed = s.run(args)
    expect(failed.code).toBe(1)
    expect(failed.log.match(/click 1/g)).toHaveLength(1)
    expect(failed.log).not.toMatch(/vncdo|xdotool type/)
    expect(failed.out).toBe("")
  })
  test("type preserves literal multiline data and cannot inject commands", () => {
    const s = sandbox({ chrome: ["INPUT"] })
    const text = "--window 42\nkey\nclick 1\n"
    const r = s.run(["type", text])
    expect(r.code).toBe(0)
    expect(readFileSync(join(s.root, "typed"), "utf8")).toBe(text)
    expect(r.log).not.toMatch(/vncdo|--window|xdotool key|xdotool click/)
    expect(r.out).toBe("")
  })
  test("invalid suffixes refuse the whole sequence", () => {
    const s = sandbox({ chrome: ["INPUT"] })
    for (const suffix of [
      ["type"],
      ["move", "1:2", "4"],
      ["click", "--repeat"],
      ["key", "--window"],
      ["exec", "foo"],
    ]) {
      const r = s.run([...click, ...suffix])
      expect(r.code).toBe(1)
      expect(r.log).not.toMatch(/xdotool|vncdo/)
    }
  })
  test("one local move+click; JSON-string raw tag survives", () => {
    const s = sandbox({ chrome: ['"INPUT"'] })
    const r = s.run(click)
    expect(JSON.parse(r.out)).toEqual({ clicked: true, activeElement: "INPUT" })
    expect(r.log.match(/^xdotool mousemove .*$/gm)).toEqual([
      "xdotool mousemove 10 20 click 1",
    ])
    expect(r.log).not.toContain("vncdo")
    s.set("mousefail", "1")
    const failed = s.run(click)
    expect(failed.code).toBe(8)
    expect(failed.log).not.toContain("vncdo")
    expect(failed.out).toBe("")
  })
  test("VNC preflight fallback propagates ambiguous errors without replay", () => {
    const s = sandbox({ chrome: ["BODY"] })
    s.set("geo.fail", "1")
    for (const failure of ["timed out", "connection refused", "lost"]) {
      s.set("vnc.fail", failure)
      const r = s.run(click)
      expect(r.code).toBe(7)
      expect(r.log.match(/^vncdo .*$/gm)).toEqual([
        "vncdo -s computer::5902 move 10 20 click 1",
      ])
      expect(r.log).not.toMatch(/xdotool (mousemove|click)/)
      expect(r.out).toBe("")
    }
  })
  test("unknown focus blocks clicks; dialog bypass still respects takeover and stale bindings", () => {
    for (const marker of [
      "takeover",
      "screens/sess/display",
      "home/.open-bot/cdp/sess",
    ]) {
      const s = sandbox({ chrome: ["BODY"] })
      s.set("focus", "null")
      expect(s.run(click).code).toBe(3)
      s.set(marker, "7")
      const r = s.run(["--dialog", ...click])
      expect(r.code).toBe(1)
      expect(r.log).not.toMatch(/xdotool mousemove|vncdo/)
    }
  })
  test("delayed paste polls only the length; setup failure sends nothing", () => {
    const s = sandbox({ chrome: ["INPUT"], lengths: [0, 0, 6] })
    const text = "hello\n"
    const r = s.run(["paste", "--stdin"], text)
    expect(r.code).toBe(0)
    expect(JSON.parse(r.out).length.after).toBe(6)
    expect(readFileSync(join(s.root, "clipboard"), "utf8")).toBe(text)
    expect(r.log + r.out + r.err).not.toContain("hello")
    expect(r.log.match(/^xdotool key ctrl\+v$/gm)).toHaveLength(1)
    s.set("clipfail", "1")
    const failed = s.run(["paste", "hello"])
    expect(failed.code).toBe(1)
    expect(failed.log).not.toMatch(/xdotool key|vncdo/)
  })
})

describe("drag receipt (#240)", () => {
  test("4-coordinate drag sends interpolated moves and prints a receipt", () => {
    const s = sandbox({ chrome: ["INPUT"] })
    s.set("geo.fail", "1")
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
    expect(r.log.match(/xdotool mousemove /g)).toHaveLength(1)
    expect(r.log.match(/mousemove /g)).toHaveLength(9)
    expect(r.log).toMatch(/mousedown 1 .*mousemove 200 400 .*mouseup 1/)
    expect(r.log).not.toContain("vncdo")
  })

  test("failed local drag only attempts release", () => {
    const s = sandbox({ chrome: ["INPUT"] })
    s.set("mousefail", "1")
    const r = s.run(["drag", "1", "2", "3", "4"])
    expect(r.code).toBe(8)
    expect(r.log.match(/mousedown 1/g)).toHaveLength(1)
    expect(r.log).toContain("xdotool mouseup 1")
    expect(r.log).not.toContain("vncdo")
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

  test("a pattern in the coordinates is a usage error, never a drag", () => {
    // Without globbing off, `drag '?' '?'` expanded to the names of two
    // files in the working directory and dispatched a real two-coordinate
    // drag to them.
    const s = sandbox({ chrome: ["INPUT"] })
    writeFileSync(join(s.root, "1"), "")
    writeFileSync(join(s.root, "2"), "")
    for (const argv of [
      ["drag", "?", "?"],
      ["drag", "*", "*"],
      ["drag", "1", "2", "[1-2]", "[1-2]"],
    ]) {
      const r = s.run(argv)
      expect(r.code).toBe(1)
      expect(r.err).toContain("usage: ob-vnc --session SESSION drag")
      expect(r.log).not.toContain("vncdo")
    }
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
  test("a move that resizes the viewport is not delivered (#373)", () => {
    const r = sandbox({ chrome: ["BODY"] }).run(["move", "500", "740"])
    expect(r.code).toBe(2)
    expect(JSON.parse(r.out).reason).toBe("viewport_changed")
  })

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

  test("a key token that looks like a glob is one token, in the receipt too", () => {
    const s = sandbox({ chrome: ["BODY"] })
    writeFileSync(join(s.root, "alpha"), "")
    writeFileSync(join(s.root, "beta"), "")
    const r = s.run(["key", "*"])
    expect(r.log).toContain("xdotool key *")
    expect(JSON.parse(r.out).key).toEqual(["*"])
  })

  test("a sequence xdotool refuses is never reported as dispatched", () => {
    const s = sandbox({ chrome: ["BODY"] })
    s.set("keyfail", "1")
    const r = s.run(["key", "no-such-key"])
    expect(r.code).toBe(1)
    const receipt = JSON.parse(r.out)
    expect(receipt.dispatched).toBe(false)
    expect(receipt.key).toEqual(["no-such-key"])
  })
})

describe("native Ctrl+V postcondition (#207)", () => {
  test("a paste chord that changed the focused editable is observed", () => {
    const s = sandbox({ chrome: ["TEXTAREA"], lengths: [0, 12] })
    const r = s.run(["key", "ctrl-v"])
    expect(r.code).toBe(0)
    const receipt = JSON.parse(r.out)
    expect(receipt.pasted).toBe(true)
    expect(receipt.observed).toBe("length changed")
    expect(receipt.via).toBe("key")
    expect(receipt.length).toEqual({ before: 0, after: 12 })
    expect(r.log).toContain("xdotool key ctrl+v")
  })

  test("a paste chord the page ignored exits 2 with a hint, never a bare success", () => {
    const s = sandbox({ chrome: ["TEXTAREA"], lengths: [0, 0] })
    const r = s.run(["key", "ctrl-v"])
    expect(r.code).toBe(2)
    const receipt = JSON.parse(r.out)
    expect(receipt.pasted).toBe(false)
    expect(receipt.observed).toBe("length unchanged in the focused editable")
    expect(receipt.hint).toContain("clipboard")
    // the chord was still sent exactly once
    expect(r.log.match(/xdotool key ctrl\+v/g)).toHaveLength(1)
  })

  test("no value-bearing focus is reported as unverified, exit 0", () => {
    const s = sandbox({ chrome: ["BODY"], lengths: [-1] })
    const r = s.run(["key", "ctrl-v"])
    expect(r.code).toBe(0)
    expect(JSON.parse(r.out)).toMatchObject({
      pasted: true,
      observed: "unverified",
      via: "key",
    })
  })

  test("chord spellings ctrl+V and Ctrl-V are all recognised as a paste", () => {
    for (const chord of ["ctrl+V", "Ctrl-V", "ctrl-v"]) {
      const s = sandbox({ chrome: ["TEXTAREA"], lengths: [3, 9] })
      const r = s.run(["key", chord])
      expect(r.code).toBe(0)
      expect(JSON.parse(r.out).via).toBe("key")
    }
    // an unrelated chord keeps the plain key receipt
    const s = sandbox({ chrome: ["INPUT"], lengths: [1, 2] })
    const r = s.run(["key", "ctrl-a"])
    expect(JSON.parse(r.out).key).toEqual(["ctrl-a"])
    expect(JSON.parse(r.out).pasted).toBeUndefined()
  })

  test("the VNC fallback judges the same paste postcondition", () => {
    // no usable local X display for xdotool => the chord goes through vncdo
    const s = sandbox({ chrome: ["TEXTAREA"], lengths: [0, 0] })
    s.set("geo.fail", "1")
    const r = s.run(["key", "ctrl-v"])
    expect(r.code).toBe(2)
    const receipt = JSON.parse(r.out)
    expect(receipt.pasted).toBe(false)
    expect(receipt.key).toBeUndefined()
    expect(r.log).toContain("vncdo -s computer::5902 key")
  })

  test("every spelling of the paste chord is judged, plain-text paste too", () => {
    // `Control-v` is dispatched as ctrl+v; it used to get the bare key
    // receipt, so a paste that did nothing read as delivered.
    for (const chord of [
      "Control-v",
      "CTRL+V",
      "ctrl-shift-v",
      "Shift-Ctrl-V",
    ]) {
      const s = sandbox({ chrome: ["TEXTAREA"], lengths: [0, 0] })
      const r = s.run(["key", chord])
      expect(r.code).toBe(2)
      const receipt = JSON.parse(r.out)
      expect(receipt.pasted).toBe(false)
      expect(receipt.key).toBeUndefined()
    }
    // a hint that names the equally-long-selection case, not a refusal
    const s = sandbox({ chrome: ["TEXTAREA"], lengths: [4, 4] })
    // select-all then paste over an equally long text: lengths alone cannot
    // tell a refusal from a same-length replacement, and the hint says so
    const r = s.run(["key", "ctrl-a", "key", "ctrl-v"])
    expect(r.code).toBe(2)
    expect(JSON.parse(r.out).hint).toContain("equally long text")
  })

  test("the xclip kill is scoped to this display, never every xclip", async () => {
    // Two live processes standing in for xclip servers, each with its own
    // DISPLAY in its real /proc environ — only ours may be signalled. The
    // `ob-vnc paste` path is the one that clears the previous server.
    const sleep = Bun.which("sleep") ?? "/bin/sleep"
    const spawn = (display: string) =>
      Bun.spawn([sleep, "30"], {
        env: { PATH: "/usr/bin:/bin", DISPLAY: display },
        stdout: "ignore",
        stderr: "ignore",
      })
    const mine = spawn(":2")
    const theirs = spawn(":7")
    await Bun.sleep(80)
    const s = sandbox({ chrome: ["TEXTAREA"], lengths: [0, 5] })
    // pgrep -x xclip => the two pids above (the process NAME is irrelevant:
    // the script reads ownership from /proc/<pid>/environ, by design)
    const pgrep = join(s.root, "bin", "pgrep")
    writeFileSync(pgrep, `#!/bin/sh\necho ${mine.pid}\necho ${theirs.pid}\n`)
    chmodSync(pgrep, 0o755)
    const r = s.run(["paste", "hello"])
    expect(r.code).toBe(0)
    expect(JSON.parse(r.out).pasted).toBe(true)
    await Bun.sleep(200)
    // ground truth is the process table, not a lazily-set exitCode
    const alive = (pid: number) => {
      try {
        process.kill(pid, 0)
        return true
      } catch {
        return false
      }
    }
    expect(alive(mine.pid)).toBe(false)
    expect(mine.signalCode).toBe("SIGTERM")
    expect(alive(theirs.pid)).toBe(true)
    // no process-wide pkill is ever issued
    expect(r.log).not.toMatch(/^pkill /m)
    theirs.kill()
  })
})

// The chooser-close poll legitimately waits up to 5 s before answering
// committed:false, so these get a wider timeout than the default.
describe("file-dialog (#244)", () => {
  const T = 15_000
  // Stage a screen: window 111 is the browser ("My page — Chrome"), 4242 is
  // the native chooser titled per `dialog`.
  function staged(dialog: string) {
    const s = sandbox({ chrome: ["BODY"] })
    writeFileSync(join(s.root, "windows"), "111\n4242\n")
    writeFileSync(join(s.root, "name.111"), "My page - Chrome\n")
    writeFileSync(join(s.root, "name.4242"), `${dialog}\n`)
    return s
  }

  test(
    "a committed path: dialog focused, ctrl-l, typed, Return, closed, file present",
    async () => {
      const s = staged("Save File")
      const target = join(mkdtemp(), "out.png")
      s.set("closes", "1")
      // the "download" lands when Return is pressed
      s.set("writes", target)
      const r = s.run(["file-dialog", target])
      expect(r.code).toBe(0)
      const receipt = JSON.parse(r.out)
      expect(receipt.fileDialog).toBe(true)
      expect(receipt.committed).toBe(true)
      expect(receipt.path).toBe(target)
      expect(receipt.window).toEqual({ id: "4242", name: "Save File" })
      // the sequence: activate, verify, ctrl-l, type the path, Return
      expect(r.log).toContain("xdotool windowactivate --sync 4242")
      expect(r.log).toContain("xdotool key --clearmodifiers ctrl+l")
      expect(r.log).toContain(
        `xdotool type --clearmodifiers --delay 8 -- ${target}`,
      )
      expect(r.log).toContain("xdotool key --clearmodifiers Return")
      // never the clipboard
      expect(r.log).not.toContain("xclip")
      expect(r.log).not.toContain("ctrl+v")
    },
    T,
  )

  test(
    "the dialog staying open is committed:false, exit 2, with what was seen",
    () => {
      const s = staged("Save File")
      const target = join(mkdtemp(), "never.png")
      const r = s.run(["file-dialog", target])
      expect(r.code).toBe(2)
      const receipt = JSON.parse(r.out)
      expect(receipt.fileDialog).toBe(true)
      expect(receipt.committed).toBe(false)
      expect(receipt.observed).toBe("dialog still open, file absent")
      expect(receipt.hint).toContain("Name field")
    },
    T,
  )

  test(
    "the dialog closing without the file is never a success",
    () => {
      const s = staged("Save File")
      s.set("closes", "1")
      const target = join(mkdtemp(), "missing.png")
      const r = s.run(["file-dialog", target])
      expect(r.code).toBe(2)
      expect(JSON.parse(r.out).observed).toBe("dialog closed, file absent")
    },
    T,
  )

  test(
    "no chooser on the screen refuses with the active window named",
    () => {
      const s = staged("Save File")
      writeFileSync(join(s.root, "windows"), "111\n")
      writeFileSync(join(s.root, "active"), "111\n")
      const r = s.run(["file-dialog", "/tmp/x.png"])
      expect(r.code).toBe(2)
      const receipt = JSON.parse(r.out)
      expect(receipt.fileDialog).toBe(false)
      expect(receipt.committed).toBe(false)
      expect(receipt.observed).toBe("no Save/Open File window found")
      expect(receipt.activeWindow).toBe("My page - Chrome")
      expect(r.log).not.toContain("xdotool type")
    },
    T,
  )

  test(
    "a page whose title merely contains Save is not mistaken for the chooser",
    () => {
      const s = staged("Save File")
      writeFileSync(join(s.root, "windows"), "111\n")
      writeFileSync(join(s.root, "name.111"), "Shop — Save 20% today\n")
      const r = s.run(["file-dialog", "/tmp/x.png"])
      expect(JSON.parse(r.out).fileDialog).toBe(false)
    },
    T,
  )

  test(
    "a page whose title merely STARTS with a dialog verb is not the chooser",
    () => {
      // A prefix match would type the path into the browser's address bar.
      const s = staged("Save File")
      writeFileSync(join(s.root, "windows"), "111\n222\n")
      writeFileSync(join(s.root, "name.111"), "OpenAI — Chrome\n")
      writeFileSync(join(s.root, "name.222"), "Save the date - YouTube\n")
      const r = s.run(["file-dialog", "/tmp/x.png"])
      expect(r.code).toBe(2)
      const receipt = JSON.parse(r.out)
      expect(receipt.fileDialog).toBe(false)
      // the screen's windows are named so the caller sees what is open
      expect(receipt.windows).toEqual([
        "OpenAI — Chrome",
        "Save the date - YouTube",
      ])
      expect(r.log).not.toContain("xdotool type")
      expect(r.log).not.toContain("xdotool key")
    },
    T,
  )

  test(
    "a target that already existed and was not rewritten is not a commit",
    () => {
      const s = staged("Save File")
      s.set("closes", "1")
      const target = join(mkdtemp(), "already-there.png")
      writeFileSync(target, "old")
      const r = s.run(["file-dialog", target])
      expect(r.code).toBe(2)
      const receipt = JSON.parse(r.out)
      expect(receipt.committed).toBe(false)
      expect(receipt.observed).toBe(
        "dialog closed, file present but unmodified since before the command",
      )
      expect(receipt.hint).toContain("not proof of the save")
    },
    T,
  )

  test(
    "quotes in a path or a window title still produce a parseable receipt",
    () => {
      const s = staged("Save File")
      const target = join(mkdtemp(), 'out"1.png')
      s.set("closes", "1")
      s.set("writes", target)
      const r = s.run(["file-dialog", target])
      expect(r.code).toBe(0)
      expect(JSON.parse(r.out).path).toBe(target)
      // the same receipt family names windows when nothing matched
      const s2 = staged("Save File")
      writeFileSync(join(s2.root, "windows"), "111\n")
      writeFileSync(join(s2.root, "name.111"), 'Say "hi" — Chrome\n')
      const r2 = s2.run(["file-dialog", "/tmp/x.png"])
      expect(JSON.parse(r2.out).windows).toEqual(['Say "hi" — Chrome'])
    },
    T,
  )

  test(
    "an activatable-but-unfocused dialog reports the activation failure",
    () => {
      const s = staged("Open File")
      // windowactivate is refused: the active window stays the browser
      s.set("noactivate", "1")
      writeFileSync(join(s.root, "active"), "111\n")
      const r = s.run(["file-dialog", "/tmp/x.png"])
      expect(r.code).toBe(2)
      const receipt = JSON.parse(r.out)
      expect(receipt.committed).toBe(false)
      expect(receipt.observed).toContain("could not activate")
      expect(r.log).not.toContain("xdotool type")
    },
    T,
  )

  test("an Open chooser is done when it closes: it creates no file", () => {
    const s = staged("Open File")
    const target = join(mkdtemp(), "chosen.png")
    s.set("closes", "1")
    const r = s.run(["file-dialog", target])
    expect(r.code).toBe(0)
    const receipt = JSON.parse(r.out)
    expect(receipt.kind).toBe("open")
    expect(receipt.committed).toBe(true)
    expect(receipt.observed).toBe("dialog closed")
    expect(existsSync(target)).toBe(false)
  })

  test("two open choosers are a refusal unless one is active", () => {
    const s = staged("Save File")
    writeFileSync(join(s.root, "windows"), "111\n4242\n5353\n")
    writeFileSync(join(s.root, "name.5353"), "Save File\n")
    writeFileSync(join(s.root, "active"), "111\n")
    const r = s.run(["file-dialog", "/tmp/x.png"])
    expect(r.code).toBe(2)
    expect(JSON.parse(r.out).observed).toBe(
      "2 Save/Open File windows are open and none is active",
    )
    expect(r.log).not.toContain("xdotool type")
  })

  test("a same-second rewrite of an existing target counts as saved", () => {
    // A whole-second mtime read called about half of these "unmodified".
    const s = staged("Save File")
    const target = join(mkdtemp(), "again.png")
    writeFileSync(target, "old")
    s.set("closes", "1")
    s.set("writes", target)
    const r = s.run(["file-dialog", target])
    expect(r.code).toBe(0)
    expect(JSON.parse(r.out).committed).toBe(true)
  })

  test("a relative path is a usage error", () => {
    const s = staged("Save File")
    expect(s.run(["file-dialog", "relative.png"]).code).toBe(1)
    expect(s.run(["file-dialog"]).code).toBe(1)
  })
})
