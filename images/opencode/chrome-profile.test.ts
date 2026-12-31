import { expect, test } from "bun:test"
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

test("direct commands reject a pending login, PID reuse and delayed work on a reused port", () => {
  const root = mkdtempSync(join(tmpdir(), "ob-command-"))
  try {
    const ticket = join(root, ".commands/ses_a.ticket")
    for (const path of [".commands", "ses_a", "cdp", "vnc"])
      mkdirSync(join(root, path))
    for (const [file, value] of [
      [".commands/ses_a.lock", ""],
      ["ses_a/display", "2"],
      ["cdp/ses_a", "9224"],
      ["vnc/ses_a", "computer::5902"],
    ])
      writeFileSync(join(root, file), value)
    const guard = readFileSync(join(import.meta.dir, "screen-guard.sh"), "utf8")
      .replace(
        ". /opt/open-bot/screen-ticket.sh",
        readFileSync(join(import.meta.dir, "screen-ticket.sh"), "utf8"),
      )
      .replaceAll("/run/open-bot/screens", root)
      .replaceAll("/home/agent/.open-bot", root)
    const stamp = readFileSync(`/proc/${process.pid}/stat`, "utf8").split(
      " ",
    )[21]
    const epoch = crypto.randomUUID()
    const live = `${epoch} ready ${process.pid} ${stamp} 2`
    const run = (value: string, inherited = "") => {
      writeFileSync(ticket, value)
      return Bun.spawnSync(
        [
          "sh",
          "-ec",
          `session=ses_a; guard_no_wake=1
${guard}
if flock -xn "${root}/.commands/ses_a.lock" true; then exit 5; fi
echo delivered`,
        ],
        { env: { ...process.env, OB_COMMAND_TICKET: inherited } },
      )
    }
    expect(run(live).stdout.toString()).toBe("delivered\n")
    for (const blocked of [
      "blocked",
      "enrolled",
      live.replace("ready", "pending"),
      live.replace(` ${stamp} `, " 0 "),
    ])
      expect(run(blocked).exitCode).toBe(1)
    expect(
      run(live, `ses_a ${live.replace(epoch, crypto.randomUUID())}`).exitCode,
    ).toBe(1)
  } finally {
    rmSync(root, { force: true, recursive: true })
  }
})

// Opt in with TEST_CHROME_PROFILE_IMAGE=<reviewed local desktop image>.
// Uses only synthetic storage and the same runtime flags as docker.ts.
test.skipIf(!process.env.TEST_CHROME_PROFILE_IMAGE)(
  "only launch defers ambiguous PIDs and only a stopped writer can wait for its lease",
  async () => {
    const result = Bun.spawn(
      [
        "docker",
        "run",
        "--rm",
        "--pull=never",
        "--network",
        "none",
        "--entrypoint",
        "python3",
        "-v",
        `${import.meta.dir}:/fixture:ro`,
        process.env.TEST_CHROME_PROFILE_IMAGE ?? "",
        "-B",
        "-c",
        `
import sys, unittest
from unittest.mock import patch
sys.path.insert(0, "/fixture")
import importlib
profile = importlib.import_module("chrome-profile")
case = unittest.TestCase()
state = {"session": "ses_test", "key": "default"}
with patch.object(profile, "browsers", return_value=[123, 456]):
    case.assertIsNone(profile.browser(state, launching=True))
    with case.assertRaisesRegex(SystemExit, "browser_unverified"):
        profile.browser(state)
with patch.object(profile.time, "sleep") as sleep:
    with patch.object(profile.fcntl, "flock", side_effect=BlockingIOError):
        with case.assertRaisesRegex(SystemExit, "profile_busy"):
            profile.writer_lock()
        sleep.assert_not_called()
        with patch.object(profile.time, "monotonic", side_effect=[0, 2]):
            with case.assertRaisesRegex(SystemExit, "profile_busy"):
                profile.writer_lock(after_stop=True)
    with patch.object(profile.fcntl, "flock", side_effect=[BlockingIOError, None]) as lock:
        profile.writer_lock(after_stop=True)
        case.assertEqual(lock.call_count, 2)
        sleep.assert_called_once()
`,
      ],
      { stderr: "inherit" },
    )
    expect(await result.exited).toBe(0)
  },
)

for (const browser of ["chrome", "chromium"]) {
  test.skipIf(!process.env.TEST_CHROME_PROFILE_IMAGE)(
    `real ${browser} keeps profiles separate across switch, purge and release`,
    async () => {
      const run = Bun.spawn(
        [
          "docker",
          "run",
          "--rm",
          "--pull=never",
          "--network",
          "none",
          "--cap-add",
          "SYS_ADMIN",
          "--security-opt",
          "apparmor=unconfined",
          "--shm-size",
          "1g",
          "--entrypoint",
          "sh",
          "-v",
          `${import.meta.dir}:/fixture:ro`,
          process.env.TEST_CHROME_PROFILE_IMAGE ?? "",
          "-ec",
          `
      set -eu
      cd /opt/open-bot
      cp /fixture/close-screen-browser.ts /fixture/screen-*.sh /fixture/chrome-profile.* /fixture/sync-chromium.sh .
      chmod +x ./*.sh
      cp /fixture/ob-chrome.sh /usr/local/bin/ob-chrome
      chmod +x /usr/local/bin/ob-chrome
      ${browser === "chromium" ? "rm -f /opt/google/chrome/google-chrome" : "test -x /opt/google/chrome/google-chrome"}
      root=/home/agent/.config/open-bot-chrome
      state=/home/agent/.open-bot
      gates=/run/open-bot/screens/.commands
      mkdir -p "$state" "$root" /home/agent/.config/chromium "$gates"
      chown -R agent:agent /home/agent
      uuid() { cat /proc/sys/kernel/random/uuid; }
      profile() { ./chrome-profile.sh "$@"; }
      agent() { runuser -u agent -- ob-chrome --session ses_a "$@"; }
      denied() { if "$@" >/dev/null 2>&1; then echo "Unexpected acceptance of $1"; exit 1; fi; }
      work=$(uuid); one=$(uuid); personal=$(uuid); two=$(uuid); epoch=$(uuid)
      profile create "$work" "$one"
      profile create "$work" "$one"
      denied profile create "$work" "$two"
      profile create "$personal" "$two"
      denied profile check "$work" "$two"
      denied profile delete "$personal" "$one"
      denied profile delete "../escape" "$two"
      ln -s "$root/$work" "$root/$epoch"
      denied profile delete "$epoch" "$one"
      ./screen-up.sh ses_a 2
      test "$(profile status ses_a)" = legacy
      test "$(profile empty ses_a legacy)" = empty
      touch "$state/vnc/ses_a.hold"
      denied profile switch ses_a 2 "$work" "$one" "$epoch"
      rm "$state/vnc/ses_a.hold"
      profile switch ses_a 2 "$work" "$one" "$epoch" "$(uuid)"
      denied agent url
      denied profile publish ses_a "$(uuid)"
      test "$(profile status ses_a --phase)" = "pending:$epoch"
      cp "$gates/ses_a.ticket" /tmp/pending-ticket
      profile publish ses_a "$epoch"
      test "$(profile status ses_a --phase)" = "$epoch"
      # Reproduce an interruption between the state and ticket writes.
      cp /tmp/pending-ticket "$gates/ses_a.ticket"
      denied agent url
      test "$(profile status ses_a --phase)" = "pending:$epoch"
      denied profile publish ses_a "$(uuid)"
      profile publish ses_a "$epoch"
      profile publish ses_a "$epoch"
      test "$(profile status ses_a)" = "$epoch"
      test "$(stat -c %a "$root/$work")" = 700
      denied flock -xn "$gates/$work.writer" true
      denied profile delete "$work" "$one"
      denied ./screen-up.sh ses_ab 3 "$work" "$one" "$(uuid)"
      denied ./screen-up.sh ses_a 2
      echo legacy-marker > /home/agent/.config/chromium/canary
      echo named-marker > "$root/$work/canary"
      python3 -m http.server 8383 --bind 127.0.0.1 --directory /tmp >/dev/null 2>&1 &
      sleep .3
      agent navigate http://127.0.0.1:8383/ >/dev/null
      agent eval 'localStorage.setItem("identity","Work"); document.cookie="account=work; Max-Age=600"; localStorage.identity' | grep -q Work
      test "$(profile empty ses_a "$epoch")" = unknown
      echo private > "$state/cdp/ses_a.tab"
      echo private > "$state/capture-9224.json"
      epoch2=$(uuid)
      profile switch ses_a 2 "$personal" "$two" "$epoch2"
      profile publish ses_a "$epoch2"
      test ! -e "$state/cdp/ses_a.tab"
      test ! -e "$state/capture-9224.json"
      test ! -e "$root/$personal/canary"
      agent navigate http://127.0.0.1:8383/ >/dev/null
      agent eval '(!localStorage.identity && !document.cookie.includes("account=work")) ? "clean" : "unexpected"' | grep -q clean
      epoch3=$(uuid)
      ./screen-up.sh ses_ab 3 "$work" "$one" "$epoch3"
      ./screen-down.sh ses_ab --purge
      test -f "$root/$work/canary"
      test "$(cat /home/agent/.config/chromium/canary)" = legacy-marker
      epoch4=$(uuid)
      profile switch ses_a 2 "$work" "$one" "$epoch4"
      profile publish ses_a "$epoch4"
      agent navigate http://127.0.0.1:8383/ >/dev/null
      agent eval '(localStorage.identity==="Work" && document.cookie.includes("account=work")) ? "restored" : "missing"' | grep -q restored
      denied ./screen-down.sh ses_a --expect "$epoch2"
      # Rechecking this same account must drain its writer, require fresh
      # approval, and never dispatch output from the previous browser.
      epoch5=$(uuid)
      profile switch ses_a 2 "$work" "$one" "$epoch5" "$(uuid)"
      denied agent url
      profile publish ses_a "$epoch5"
      denied profile publish ses_a "$epoch4"
      # Simulate the user closing the last browser window outside control.
      address=$(curl -fsS http://127.0.0.1:9224/json/version | jq -r .webSocketDebuggerUrl)
      runuser -u agent -- bun ./close-screen-browser.ts "$address"
      for i in $(seq 1 30); do
        if [ "$(profile status ses_a 2>/dev/null || :)" = crashed ]; then break; fi
        sleep .1
      done
      test "$(profile status ses_a)" = crashed
      denied ./screen-up.sh ses_a 2
      denied ./screen-up.sh ses_a 2 "$work" "$one" "$epoch5"
      epoch6=$(uuid)
      ./screen-up.sh ses_a 2 "$work" "$one" "$epoch6"
      test "$(profile status ses_a)" = "$epoch6"
      ./screen-up.sh ses_a 2 "$work" "$one" "$epoch6"
      denied ./screen-down.sh ses_a --release "$epoch2"
      ./screen-down.sh ses_a --release "$epoch6"
      test "$(profile status ses_a)" = absent
      test -z "$(./screen-list.sh)"
      denied ./screen-up.sh ses_a 2
      profile delete "$work" "$one"
      profile delete "$work" "$one"
      test ! -d "$root/$work"
      test -d "$root/$personal"
      echo passed
    `,
        ],
        { stdout: "pipe", stderr: "pipe" },
      )
      const [code, stdout, stderr] = await Promise.all([
        run.exited,
        new Response(run.stdout).text(),
        new Response(run.stderr).text(),
      ])
      expect({
        code,
        stderr: code ? stderr : "",
        last: stdout.trim().split("\n").at(-1),
      }).toEqual({ code: 0, stderr: "", last: "passed" })
    },
    90000,
  )
}
