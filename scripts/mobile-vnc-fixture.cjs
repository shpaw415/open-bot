// Real client and server with a throwaway, cookie-protected X display.
// No host desktop, dashboard credentials, network listener or published port.
const { spawn, execFileSync } = require("node:child_process")
const { randomBytes } = require("node:crypto")
const { once } = require("node:events")
const fs = require("node:fs")
const path = require("node:path")
const os = require("node:os")

// x11vnc's inetd mode requires a bidirectional socket on fd 0. Bridge only
// this container's stdin/stdout to that socket inside its private namespace.
const relay = `
import os,socket,subprocess,sys,threading
listener = socket.socket()
listener.bind(("127.0.0.1", 0))
listener.listen(1)
client = socket.create_connection(listener.getsockname())
server, _ = listener.accept()
listener.close()
proc = subprocess.Popen(["x11vnc", "-inetd", "-q", "-nopw", "-noxdamage",
    "-noshm", "-snapfb", "-remap", "/opt/open-bot/keypad.remap"],
    stdin=server, stdout=server)
server.close()
def upload():
    while True:
        data = os.read(0,65536)
        if not data: break
        client.sendall(data)
    client.shutdown(socket.SHUT_WR)
threading.Thread(target=upload, daemon=True).start()
while True:
    data = client.recv(65536)
    if not data: break
    sys.stdout.buffer.write(data)
    sys.stdout.buffer.flush()
proc.wait(timeout=3)
`

module.exports = async function fixture(dir, chromium, executablePath) {
  const image = process.env.TEST_COMPUTER_IMAGE || "open-bot-computer:local"
  const docker = [
    "run",
    "--rm",
    "--pull=never",
    "--network=none",
    "--read-only",
  ]
  const assets = path.join(dir, "novnc")
  fs.mkdirSync(assets)
  const tar = execFileSync(
    "docker",
    [
      ...docker,
      "--entrypoint",
      "tar",
      image,
      "-C",
      "/usr/share/novnc",
      "-cf",
      "-",
      "app",
      "core",
      "vendor",
      "vnc.html",
    ],
    { maxBuffer: 20e6 },
  )
  execFileSync("tar", ["-xf", "-", "-C", assets], { input: tar })
  const auth = path.join(dir, "Xauthority")
  const cookie = randomBytes(16).toString("hex")
  fs.writeFileSync(auth, "", { mode: 0o600 })
  const add = (display) =>
    execFileSync("xauth", ["-f", auth, "add", display, ".", cookie])
  add(":0")
  const xvfb = spawn(
    "Xvfb",
    [
      "-displayfd",
      "1",
      "-auth",
      auth,
      "-nolisten",
      "tcp",
      "-screen",
      "0",
      "1920x1200x24",
      "-extension",
      "MIT-SHM",
    ],
    { stdio: ["ignore", "pipe", "inherit"] },
  )
  let desktop
  const channels = new Set()
  async function close() {
    for (const stream of channels) stream.stdin.end()
    await desktop?.close()
    xvfb.kill()
  }
  try {
    const number = (
      await once(xvfb.stdout, "data", { signal: AbortSignal.timeout(5000) })
    )[0]
      .toString()
      .trim()
    if (!/^\d+$/.test(number)) throw Error("Missing disposable X display")
    const display = `:${number}`
    add(display)
    const socket = `/tmp/.X11-unix/X${number}`
    desktop = await chromium.launch({
      executablePath,
      headless: false,
      args: [
        "--disable-dev-shm-usage",
        "--window-position=0,0",
        "--window-size=1920,1200",
        "--no-first-run",
      ],
      env: {
        ...process.env,
        DISPLAY: display,
        XAUTHORITY: auth,
        WAYLAND_DISPLAY: "",
      },
    })
    const target = await desktop.newPage({ viewport: null })
    await target.setContent(`<style>body{background:repeating-linear-gradient(45deg,#001c5b,#001c5b 26px,#005881 26px,#005881 42px)}
      input{position:fixed;inset:10%;height:80%;width:80%;font-size:30px}</style>
      <form><input autofocus></form><script>
      window.events=[]
      for(const k of ['pointerdown','pointerup','wheel','keydown'])
        addEventListener(k, e=>events.push([e.type,e.button,e.screenX,e.screenY,e.key,e.deltaY]),true)
      addEventListener("submit",e=>{e.preventDefault();events.push(["submit"])})
      addEventListener("contextmenu",e=>e.preventDefault())
      </script>`)
    await target.locator("input").focus()
    execFileSync(
      "xdotool",
      ["search", "--onlyvisible", "--class", "chrome", "windowfocus"],
      { env: { ...process.env, DISPLAY: display, XAUTHORITY: auth } },
    )
    const connect = (ws) => {
      const stream = spawn(
        "docker",
        [
          ...docker,
          "-i",
          "--hostname",
          os.hostname(),
          "-v",
          `${socket}:${socket}:ro`,
          "-v",
          `${auth}:/Xauthority:ro`,
          "-e",
          `DISPLAY=${display}`,
          "-e",
          "XAUTHORITY=/Xauthority",
          "--entrypoint",
          "python3",
          image,
          "-c",
          relay,
        ],
        { stdio: ["pipe", "pipe", "inherit"] },
      )
      channels.add(stream)
      stream.stdin.on("error", () => ws.close())
      stream.on("exit", () => {
        channels.delete(stream)
        ws.close()
      })
      stream.stdout.on("data", (data) => ws.send(data))
      ws.onMessage((data) => stream.stdin.write(data))
      ws.onClose(() => stream.stdin.end())
    }
    const pointer = () => {
      const output = execFileSync("xdotool", ["getmouselocation", "--shell"], {
        env: { ...process.env, DISPLAY: display, XAUTHORITY: auth },
        encoding: "utf8",
      })
      return [
        Number(/^X=(\d+)/m.exec(output)?.[1]),
        Number(/^Y=(\d+)/m.exec(output)?.[1]),
      ]
    }
    return { assets, target, close, connect, pointer }
  } catch (e) {
    await close()
    throw e
  }
}
