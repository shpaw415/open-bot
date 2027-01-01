import { expect, test } from "bun:test"
import { resolve } from "node:path"
import { openDatabase } from "@open-bot/db"
import { blockArgs, checkDiskContainers, restartPolicy } from "./disk-storage"
import { writeAgentUpload } from "./docker"
import { computerImage, names, opencodeImage, vikingImage } from "./env"
import { docker, sh } from "./shell"
import { hardwareStats } from "./stats"

const exercise = process.env.TEST_DESKTOP_DISK === "1" ? test : test.skip

// No live accounts, network, provider keys or host storage. Check the actual
// image boot contracts and writes to a tiny kernel-bounded scratch volume.
exercise(
  "Block boots read-only personal containers and rejects writes on a full volume",
  async () => {
    const id = crypto.randomUUID()
    const scratch = crypto.randomUUID()
    const containers: string[] = []
    async function start(
      role: Parameters<typeof blockArgs>[0],
      args: string[],
      owner = id,
    ) {
      const flags = blockArgs(role, 1)
      const cid = (
        await docker([
          "run",
          "--pull=never",
          "--network=none",
          "--rm",
          "-d",
          "--name",
          names(owner)[role],
          "--restart",
          restartPolicy(flags),
          ...flags,
          ...args,
        ])
      ).trim()
      containers.push(cid)
      return cid
    }
    async function ready(cid: string, args: string[]) {
      for (let i = 0; i < 60; i++) {
        const out = await sh(["docker", "exec", cid, ...args], undefined, 5000)
        if (!out.code) return
        if (/not running|No such container/.test(out.stderr)) break
        await Bun.sleep(1000)
      }
      throw Error("Isolated desktop service did not become ready")
    }
    try {
      const desktop = await start("opencode", [
        "--memory=2g",
        "--cpus=2",
        "--shm-size=1g",
        "-e",
        "HOME=/home/agent",
        "-e",
        "OPENVIKING_URL=http://127.0.0.1:1933",
        "-e",
        "OPENVIKING_API_KEY=fixture",
        "-e",
        "OPEN_BOT_CONTROL_URL=http://127.0.0.1:8787",
        "-v",
        "/home/agent",
        "-v",
        "/usr/local",
        "-v",
        "/tmp/.X11-unix",
        "--mount",
        `type=bind,src=${resolve(import.meta.dir, "../../../images/opencode/entrypoint.sh")},dst=/opt/open-bot/entrypoint.sh,readonly`,
        "--mount",
        `type=bind,src=${resolve(import.meta.dir, "../../../images/opencode/screen-up.sh")},dst=/opt/open-bot/screen-up.sh,readonly`,
        opencodeImage,
      ])
      const screen = await start("computer", [
        "--memory=512m",
        "-v",
        "/tmp/.X11-unix",
        computerImage,
      ])
      const model = {
        provider: "openai",
        api_key: "fixture",
        api_base: "http://127.0.0.1:65535/v1",
      }
      const conf = {
        server: {
          host: "0.0.0.0",
          port: 1933,
          root_api_key: crypto.randomUUID(),
        },
        storage: {
          workspace: "/data",
          vectordb: { name: "context", backend: "local", path: "/data" },
          agfs: { backend: "local", path: "/data" },
        },
        embedding: {
          dense: {
            ...model,
            model: "text-embedding-3-small",
            input: "text",
            dimension: 1536,
          },
        },
        vlm: { ...model, model: "gpt-4o-mini" },
      }
      const memory = await start("viking", [
        "--memory=1536m",
        "-v",
        "/data",
        "-e",
        `OPENVIKING_CONF_CONTENT=${JSON.stringify(conf)}`,
        vikingImage,
      ])
      await ready(desktop, [
        "curl",
        "-fsS",
        "http://127.0.0.1:4096/global/health",
      ])
      await ready(screen, [
        "python3",
        "-c",
        "import urllib.request; urllib.request.urlopen('http://127.0.0.1:6080/vnc.html')",
      ])
      await ready(memory, [
        "python",
        "-c",
        "import urllib.request; urllib.request.urlopen('http://127.0.0.1:1933/health')",
      ])
      // A healthy server and a listening CDP port can both coexist with
      // a dead renderer. Read the browser's own rendered sandbox report.
      await docker(
        [
          "exec",
          desktop,
          "/bin/sh",
          "/opt/open-bot/screen-up.sh",
          "fixture",
          "2",
        ],
        undefined,
        45_000,
      )
      const report = await docker(
        [
          "exec",
          "-u",
          "agent",
          desktop,
          "bun",
          "-e",
          `
        const page = await (await fetch("http://127.0.0.1:9224/json/new?chrome://sandbox", {method:"PUT"})).json()
        const socket = new WebSocket(page.webSocketDebuggerUrl)
        function read() {
          socket.send(JSON.stringify({ id:1, method:"Runtime.evaluate", params:{
            expression:"document.body?.innerText", returnByValue:true,
          }}))
        }
        socket.onopen = read
        socket.onmessage = ({data}) => {
          const text = JSON.parse(data).result?.result?.value
          if (!text?.includes("Seccomp-BPF")) return setTimeout(read, 100)
          console.log(text)
          socket.close()
        }
        setTimeout(() => process.exit(1), 10000).unref()
      `,
        ],
        undefined,
        15_000,
      )
      expect(report).toMatch(/Layer 1 Sandbox\s+Namespace/)
      for (const feature of [
        "PID namespaces",
        "Network namespaces",
        "Seccomp-BPF sandbox",
      ])
        expect(report).toMatch(new RegExp(feature + "\\s+Yes"))
      await expect(checkDiskContainers(id, 1, true)).rejects.toMatchObject({
        code: "disk_running",
      })
      // Anonymous fixture volumes cannot be adopted as private storage.
      await expect(checkDiskContainers(id, 1, false)).rejects.toMatchObject({
        code: "disk_stale",
      })
      for (const cid of containers)
        expect(
          (await sh(["docker", "exec", cid, "touch", "/outside"])).code,
        ).not.toBe(0)
      const path = "/home/agent/workspace/uploads/first-attachment.bin"
      await writeAgentUpload(id, path, new Uint8Array(10))
      expect(
        (await docker(["exec", desktop, "stat", "-c", "%s", path])).trim(),
      ).toBe("10")
      await docker(["stop", "-t", "3", desktop])
      containers.shift()
      const small = await start(
        "opencode",
        [
          "--memory=256m",
          "--tmpfs",
          "/home/agent:rw,size=4m,mode=1777",
          "--entrypoint",
          "sleep",
          opencodeImage,
          "120",
        ],
        scratch,
      )
      await writeAgentUpload(scratch, path, new Uint8Array(1024))
      await docker([
        "exec",
        "-u",
        "agent",
        small,
        "fallocate",
        "-l",
        "3M",
        "/home/agent/pad",
      ])
      await expect(
        writeAgentUpload(
          scratch,
          path + ".over",
          new Uint8Array(2 * 1024 ** 2),
        ),
      ).rejects.toMatchObject({ status: 507 })
      expect(
        (
          await docker([
            "exec",
            small,
            "ls",
            "-A",
            "/home/agent/workspace/uploads",
          ])
        ).trim(),
      ).toBe("first-attachment.bin")
      expect(
        (
          await sh([
            "docker",
            "exec",
            "-u",
            "agent",
            small,
            "dd",
            "if=/dev/zero",
            "of=/home/agent/extra",
            "bs=1M",
            "count=2",
          ])
        ).code,
      ).not.toBe(0)
      expect(
        (await docker(["exec", small, "stat", "-c", "%s", path])).trim(),
      ).toBe("1024")
      await docker(["exec", "-u", "agent", small, "rm", "/home/agent/pad"])
      await writeAgentUpload(scratch, path + ".retry", new Uint8Array(1024))
    } finally {
      for (const cid of containers) await sh(["docker", "stop", "-t", "2", cid])
    }
  },
  150_000,
)

exercise(
  "Warn counts private files beside a mounted Team project",
  async () => {
    const id = crypto.randomUUID()
    const slug = "disk-" + id
    const volume = "ob-proj-" + slug
    const shared = "/home/agent/workspace/shared"
    const db = openDatabase(":memory:")
    db.setSetting("desktop_disk_policy", "warn")
    db.setSetting("desktop_disk_max_gb", "1")
    let cid: string | undefined
    try {
      await docker(["volume", "create", volume])
      cid = (
        await docker([
          "run",
          "--pull=never",
          "--network=none",
          "--read-only",
          "--memory=256m",
          "-d",
          "--name",
          names(id).opencode,
          "--entrypoint",
          "/bin/sleep",
          "--mount",
          "type=volume,dst=/home/agent,volume-nocopy",
          "--mount",
          "type=volume,dst=/usr/local,volume-nocopy",
          "--mount",
          `type=volume,src=${volume},dst=${shared}/${slug},volume-nocopy`,
          opencodeImage,
          "90",
        ])
      ).trim()
      const read = async () => {
        const stats = await hardwareStats(id, db)
        expect(stats.sample).not.toBeNull()
        return stats.sample!.diskUsed
      }
      const before = await read()
      await docker([
        "exec",
        cid,
        "fallocate",
        "-l",
        "4M",
        shared + "/" + slug + "/team",
      ])
      expect(await read()).toBe(before)
      await docker(["exec", cid, "fallocate", "-l", "1M", shared + "/private"])
      expect(await read()).toBeGreaterThanOrEqual(before + 1024 ** 2)
    } finally {
      db.close()
      if (cid) await sh(["docker", "rm", "-f", "-v", cid])
      await docker(["volume", "rm", volume])
    }
  },
  60_000,
)
