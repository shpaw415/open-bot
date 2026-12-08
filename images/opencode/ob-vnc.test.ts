import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"

const script = readFileSync(join(import.meta.dir, "ob-vnc.sh"), "utf8")

// vncdotool resolves a key token as KEYMAP.get(k) or ord(k): a multi-char
// token missing from KEYMAP crashes with "ord() expected a character"
// (vncdotool client.py). Every token the key-normalization case in
// ob-vnc.sh can emit must therefore be a KEYMAP name or a single
// character. List dumped from the image's vncdotool keys.py (2026-11-17).
const VNCDOTOOL_KEYMAP = new Set(
  "alt bslash bsp caplk ctrl del delete down end enter esc f1 f10 f11 f12 f13 f14 f15 f16 f17 f18 f19 f2 f20 f3 f4 f5 f6 f7 f8 f9 fslash home hyper ins kp0 kp1 kp2 kp3 kp4 kp5 kp6 kp7 kp8 kp9 kpenter lalt lctrl left lhyper lmeta lshift lsuper meta minus numlk pause pgdn pgup ralt rctrl return rhyper right rmeta rshift rsuper sb scrlk shift slash space spacebar super sysrq tab up".split(
    " ",
  ),
)

function validVncToken(token: string): boolean {
  if (token.length === 1) return true
  // A chord like ctrl-= splits on '-': every part must resolve.
  return token
    .split("-")
    .every((part) => part.length === 1 || VNCDOTOOL_KEYMAP.has(part))
}

describe("ob-vnc key normalization (#124)", () => {
  test("ctrl-plus normalizes to the single-char equal chord vncdo accepts", () => {
    expect(script).toContain("plus) arg== ;;")
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal shell ${…} expansion in the script under test
    expect(script).toContain('*-plus) arg="${lowered%-plus}-=" ;;')
    expect(script).not.toContain("arg=equal")
    expect(script).not.toContain('-equal"')
  })

  test("every token the normalization case can emit resolves in vncdotool", () => {
    // The last such case is the key-token normalization (an earlier one
    // only rewrites '+' chords to '-' chords, #130).
    const block = script.slice(script.lastIndexOf('case "$lowered" in'))
    const arms = block.slice(0, block.indexOf("esac"))
    const emitted = [
      ...arms.matchAll(/arg="?([^";]+?)"? ;;|arg=([^\s;]+) ;;|arg=\$lowered/g),
    ]
      .map((m) => (m[1] ?? m[2] ?? "").trim())
      .filter(Boolean)
    expect(emitted.length).toBeGreaterThan(5)
    for (const token of emitted) {
      // The *) arm passes the user's own lowercased token through; only
      // tokens this script itself invents are checked here.
      if (token === "$lowered") continue
      // *-plus emits "<prefix>-=": the prefix is the user's modifier.
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal shell ${…} expansion in the script under test
      const concrete = token.replace("${lowered%-plus}", "ctrl")
      expect(validVncToken(concrete)).toBe(true)
    }
    expect(validVncToken("ctrl-=")).toBe(true)
    expect(validVncToken("ctrl-equal")).toBe(false)
    expect(validVncToken("ctrl-plus")).toBe(false)
  })

  test("xkey translates whole chords to xdotool keysyms (#130)", () => {
    const fn = script.slice(script.indexOf("xkey()"))
    const body = fn.slice(0, fn.indexOf("\n}\n") + 2)
    // Include any xkey_* helpers defined right before xkey.
    const helpers = script.slice(0, script.indexOf("xkey()"))
    const helperStart = helpers.lastIndexOf("xkey_one()")
    const prelude = helperStart >= 0 ? helpers.slice(helperStart) : ""
    const run = (token: string) => {
      const proc = Bun.spawnSync([
        "sh",
        "-c",
        `${prelude}${body}\nxkey "$1"`,
        "sh",
        token,
      ])
      expect(proc.exitCode).toBe(0)
      return new TextDecoder().decode(proc.stdout)
    }
    expect(run("ctrl-plus")).toBe("ctrl+equal")
    expect(run("ctrl-=")).toBe("ctrl+equal")
    expect(run("ctrl-0")).toBe("ctrl+0")
    expect(run("shift-tab")).toBe("shift+Tab")
    expect(run("shift+tab")).toBe("shift+Tab")
    expect(run("tab")).toBe("Tab")
    expect(run("enter")).toBe("Return")
    expect(run("ctrl-a")).toBe("ctrl+a")
    // Tokens in the vnc-normalized form the routing hands xkey (#152):
    // normalization rewrites escape->esc, backspace->bsp, etc. first.
    expect(run("esc")).toBe("Escape")
    expect(run("bsp")).toBe("BackSpace")
    expect(run("pgup")).toBe("Page_Up")
    expect(run("pgdn")).toBe("Page_Down")
    expect(run("ins")).toBe("Insert")
  })

  test("pure key sequences route to xdotool before VNC (#152)", () => {
    // vncdotool -> x11vnc releases Shift around Tab (its keysym injection
    // tweaks conflicting modifiers), so shift-Tab arrived as plain Tab in
    // the field and walked focus out of the page. xdotool on the local
    // display preserves the chord; VNC stays the fallback.
    const tail = script.slice(script.lastIndexOf("# vncdotool only knows"))
    expect(tail).toContain("only_keys")
    expect(tail.indexOf("xdotool_input")).toBeGreaterThan(-1)
    expect(tail.indexOf("xdotool_input")).toBeLessThan(
      tail.lastIndexOf("vnc_input"),
    )
  })

  test("xdotool fallback translates the equal chord to its keysym name", () => {
    const xkey = script.slice(script.indexOf("xkey_one()"))
    const body = xkey.slice(0, xkey.indexOf("\n}\n"))
    expect(body).toContain("equal")
    expect(body).toContain("plus")
  })
})

describe("ob-vnc input honesty (#230/#244/#247/#253)", () => {
  test("the focus gate refuses before dispatch with a dialog bypass", () => {
    // Gate runs pre-dispatch: a refusal (exit 3) must have sent nothing.
    const gate = script.indexOf("input_gate()")
    const dispatch = script.lastIndexOf('vnc_input "$@"')
    const pasteGate = script.indexOf("input_gate", script.indexOf('"paste"'))
    expect(gate).toBeGreaterThan(-1)
    expect(pasteGate).toBeGreaterThan(-1)
    expect(pasteGate).toBeLessThan(script.indexOf("xclip -selection"))
    expect(dispatch).toBeGreaterThan(gate)
    expect(script).toContain("browser-window-not-focused")
    expect(script).toContain("exit 3")
    expect(script).toContain('"--dialog"')
    expect(script).toContain("dialog_mode=1")
    expect(script).toContain("document.hasFocus()")
    // Drag delivers pointer input like a click — gated too (#240).
    const drag = script.slice(
      script.indexOf('"drag"'),
      script.indexOf('"windows"'),
    )
    expect(drag).toContain("input_gate")
  })

  test("move stays ungated (positioning is not delivery)", () => {
    const gateScan = script.slice(
      script.indexOf("gate=0"),
      script.indexOf('if [ "$gate" = 1 ]'),
    )
    expect(gateScan).not.toMatch(/\|\s*\n?\s*move\)/)
    expect(gateScan).toContain("click")
    expect(gateScan).toContain("type")
    expect(gateScan).toContain("key | keyup")
  })

  test("paste answers with a length-only receipt, never the text", () => {
    const paste = script.slice(
      script.indexOf('"paste"'),
      script.indexOf('"drag"'),
    )
    expect(paste).toContain("focused_length")
    expect(paste).toContain("length unchanged in the focused editable")
    expect(paste).toContain('"pasted":false')
    expect(paste).toContain('"pasted":true')
    expect(paste).toContain("exit 2")
    // The postcondition reads lengths only; the paste text must not enter
    // any argv (#228/#229).
    expect(paste).not.toContain('-- "$text" >>')
  })

  test("click reports where page focus landed (#230)", () => {
    const tail = script.slice(script.lastIndexOf('if vnc_input "$@"; then'))
    expect(tail).toContain("dispatch_click")
    expect(tail).toContain("activeElement")
    expect(tail).toContain('"clicked":true')
  })
})

// Source-level invariants the behavioural suite cannot observe, because they
// are about what must NEVER be written down. Exit codes, dispatch sequences
// and receipt shapes are exercised for real in ob-vnc.behavior.test.ts.
describe("ob-vnc receipt honesty (#207/#228/#229/#240/#244)", () => {
  test("no receipt line ever carries the typed or pasted text", () => {
    const receiptLines = script
      .split("\n")
      .filter((line) => /printf '\{/.test(line))
    expect(receiptLines.length).toBeGreaterThan(5)
    for (const line of receiptLines) {
      // neither inside the format string nor as one of its arguments
      expect(line).not.toMatch(/\$text\b/)
    }
  })

  test("receipt fields that are caller- or page-chosen go through jstr", () => {
    // selector, path, window title, key token: each is escaped, never
    // spliced raw between quotes
    expect(script).toContain('"expect":%s,"activeElement":%s')
    expect(script).toContain('"path":%s')
    expect(script).toContain('"windows":[%s]')
    expect(script).not.toContain('"expect":"%s"')
    expect(script).not.toContain('"path":"%s"')
    expect(script).not.toContain('"activeElement":"%s"')
  })

  test("no process-wide kill of another screen's clipboard server", () => {
    const invoked = script
      .split("\n")
      .filter((line) => /^\s*pkill\b/.test(line))
    expect(invoked).toEqual([])
    expect(script).toContain("kill_display_xclip")
  })

  test("the file chooser is matched by its exact title, never a prefix", () => {
    const fileDialog = script.slice(
      script.indexOf('"file-dialog"'),
      script.indexOf('"windows"'),
    )
    // Chromium's own chooser titles
    expect(fileDialog).toContain(
      '"Save File" | "Open File" | "Open Files" | "Select Folder" | "Select Folder to Upload"',
    )
    expect(fileDialog).not.toContain('"Save As"')
    expect(fileDialog).not.toMatch(
      /"Open"\* |"Save"\* |"Export"\* |"Upload"\* /,
    )
    expect(fileDialog).not.toContain("xprop")
  })
})
