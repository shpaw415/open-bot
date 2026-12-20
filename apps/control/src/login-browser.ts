import { containerIp } from "./docker"
import { computerImage, names, opencodeImage } from "./env"
import { randomToken } from "./passwords"
import { docker } from "./shell"

// The browser needs the CLI's loopback, but no desktop files, environment,
// shared profile, chat display or debugging port. The viewer shares only a
// disposable /tmp volume with it. X11 also listens on an abstract socket in
// the CLI network namespace, so require a fresh cookie even on local X11.
const browser = `
set -eu
umask 077
export DISPLAY=:99 XAUTHORITY=/tmp/login.auth HOME=/home/agent
mkdir -p /tmp/.X11-unix
python3 - <<'PY'
import os,struct
def field(value):
    return struct.pack(">H",len(value))+value
with open("/tmp/login.auth","wb") as f:
    f.write(struct.pack(">H",65535)+field(b"")+field(b"99")+field(b"MIT-MAGIC-COOKIE-1")+field(os.urandom(16)))
PY
Xvfb :99 -screen 0 1280x900x24 -nolisten tcp -auth "$XAUTHORITY" &
until [ -S /tmp/.X11-unix/X99 ]; do sleep .1; done
until [ -f /tmp/ready ]; do sleep .1; done
read -r url </tmp/link
rm /tmp/link
openbox >/dev/null 2>&1 &
chrome=$(command -v google-chrome || command -v chromium)
exec "$chrome" --no-first-run --disable-search-engine-choice-screen --disable-dev-shm-usage \
  --user-data-dir=/home/agent/login --incognito --start-maximized "$url" >/dev/null 2>&1
`

const viewer = `
set -eu
until [ -S /tmp/.X11-unix/X99 ]; do sleep .1; done
x11vnc -display :99 -auth /tmp/login.auth -localhost -rfbport 5900 -nopw -forever -noshm -noxdamage &
exec websockify --token-plugin TokenFile --token-source /tmp/token 6080 >/dev/null 2>&1
`

// Bound both processes even if the control plane is restarted mid-login.
const common = [
  "run",
  "--rm",
  "-d",
  "--cap-drop",
  "ALL",
  "--security-opt",
  "no-new-privileges",
  "--pids-limit",
  "256",
  "--entrypoint",
  "timeout",
]
const command = ["-k", "2", "600", "sh", "-c"]

export async function startLoginBrowser(userId: string, link: string) {
  const desktop = names(userId)
  const token = randomToken()
  const containers: string[] = []
  async function close() {
    for (const id of containers.splice(0).reverse()) {
      await docker(["rm", "-f", "-v", id], undefined, 10000).catch(() => {})
    }
  }
  try {
    // Chrome's own sandbox creates user namespaces. Keep it enabled and
    // run without capabilities or a setuid helper.
    const chrome = (
      await docker(
        [
          ...common,
          "--user",
          "agent",
          "--memory",
          "1g",
          "--security-opt",
          "seccomp=unconfined",
          "--network",
          `container:${desktop.opencode}`,
          "-v",
          "/tmp",
          opencodeImage,
          ...command,
          browser,
        ],
        undefined,
        20000,
      )
    ).trim()
    containers.push(chrome)
    // No login URL or viewer capability in docker inspect or command logs.
    const uid = await docker(
      [
        "exec",
        "-i",
        chrome,
        "sh",
        "-ec",
        'umask 077; read -r token; echo "$token: 127.0.0.1:5900" >/tmp/token; cat >/tmp/link; touch /tmp/ready; id -u',
      ],
      `${token}\n${link}\n`,
      5000,
    )
    const screen = (
      await docker(
        [
          ...common,
          "--user",
          uid.trim(),
          "--memory",
          "256m",
          "--network",
          desktop.network,
          "--volumes-from",
          `${chrome}:ro`,
          computerImage,
          ...command,
          viewer,
        ],
        undefined,
        20000,
      )
    ).trim()
    containers.push(screen)
    const ip = await containerIp(screen, desktop.network)
    await docker(
      [
        "exec",
        screen,
        "python3",
        "-c",
        `
import socket,time
for port in (5900,6080):
    for i in range(80):
        try:
            socket.create_connection(("127.0.0.1",port),.2).close()
            break
        except OSError:
            time.sleep(.1)
    else:
        raise SystemExit(1)
`,
      ],
      undefined,
      18000,
    )
    return { target: `ws://${ip}:6080/websockify?token=${token}`, close }
  } catch {
    await close()
    throw new Error("Could not start the sign-in browser")
  }
}
