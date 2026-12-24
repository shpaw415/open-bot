import { Database } from "bun:sqlite"
import { expect, spyOn, test } from "bun:test"
import {
  copyFileSync,
  existsSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"
import * as wake from "../desktop-wake"
import * as docker from "../docker"
import * as pages from "../plugin-pages"
import { createServer } from "../server"
import { image, required, setup, user } from "./fixtures.test-support"
import { workerLease } from "./lease"
import { management, origin, path } from "./listener.test-support"
import { connect } from "./room.test-support"
import * as runner from "./runner"
import { workerSupervisor } from "./supervisor"

const enabled = { OPEN_BOT_WORKERS: "1", OPEN_BOT_WORKER_IMAGE: image }
const identity = { owner: user, origin, proxyIp: "127.0.0.1" }
const linux = test.if(process.platform === "linux" && process.arch === "x64")
const dockerTest = test.if(process.env.TEST_WORKER_DOCKER === "1")

linux(
  "standby hold blocks enabled and disabled boot even with a damaged marker",
  async () => {
    const h = setup()
    const hold = join(h.dir, ".standby-hold")
    try {
      writeFileSync(hold, "")
      expect(() => workerSupervisor(h.dir, enabled)).toThrow(
        "Standby is held offline",
      )
      rmSync(hold)
      symlinkSync("missing", hold)
      expect(() => workerSupervisor(h.dir, {})).toThrow(
        "Standby is held offline",
      )
      expect(existsSync(join(h.dir, ".worker-instance.lock"))).toBeFalse()
    } finally {
      await h.close()
    }
  },
)

linux(
  "fresh disabled control holds ownership before restore without touching Docker",
  async () => {
    const h = setup()
    const reap = spyOn(runner, "reapOrphans").mockRejectedValue(
      Error("unexpected"),
    )
    const recover = spyOn(h.db.workers, "recover")
    const control = workerSupervisor(h.dir, {})
    try {
      expect(() => workerSupervisor(h.dir, enabled)).toThrow()
      expect(await control.start(h.db)).toBe("disabled")
      expect(control.pilot(identity)).toBeUndefined()
      expect(recover).toHaveBeenCalledTimes(1)
      await control.shutdown()
      for (const pin of ["", "latest", "sha256:abc", image.toUpperCase()]) {
        const next = workerSupervisor(h.dir, {
          ...enabled,
          OPEN_BOT_WORKER_IMAGE: pin,
        })
        try {
          expect(await next.start(h.db)).toBe("configuration")
          expect(next.pilot(identity)).toBeUndefined()
        } finally {
          await next.shutdown()
        }
      }
      expect(reap).not.toHaveBeenCalled()
    } finally {
      recover.mockRestore()
      reap.mockRestore()
      await control.shutdown()
      await h.close()
    }
  },
)

linux(
  "lease survives restart and refuses aliasing another instance",
  async () => {
    const a = setup(),
      b = setup(),
      c = setup()
    const file = (dir: string) => join(dir, ".worker-instance.lock")
    try {
      const first = required(workerLease(a.dir, true))
      const instance = required(first.instance)
      first.release()
      const restarted = required(workerLease(a.dir, false))
      expect(restarted.instance).toBe(instance)
      restarted.release()
      copyFileSync(file(a.dir), file(b.dir))
      const copied = required(workerLease(b.dir, true))
      expect(copied.instance).not.toBe(instance)
      copied.release()
      symlinkSync(file(a.dir), file(c.dir))
      expect(() => workerLease(c.dir, true)).toThrow()
    } finally {
      await Promise.all([a.close(), b.close(), c.close()])
    }
  },
)

linux(
  "failed cleanup or recovery blocks all features and still attempts the other operation",
  async () => {
    const h = setup()
    const reap = spyOn(runner, "reapOrphans").mockRejectedValue(
      Error("cleanup"),
    )
    const recover = spyOn(h.db.workers, "recover")
    const check = spyOn(runner, "checkWorkerImage")
    try {
      for (const phase of ["cleanup", "storage"] as const) {
        const control = workerSupervisor(h.dir, enabled)
        try {
          expect(await control.start(h.db)).toBe(phase)
          expect(control.pilot(identity)).toBeUndefined()
        } finally {
          await control.shutdown()
        }
        reap.mockResolvedValue(undefined)
        recover.mockImplementation(() => {
          throw Error("storage")
        })
      }
      expect(reap).toHaveBeenCalledTimes(2)
      expect(recover).toHaveBeenCalledTimes(2)
      expect(check).not.toHaveBeenCalled()
    } finally {
      reap.mockRestore()
      recover.mockRestore()
      check.mockRestore()
      await h.close()
    }
  },
)

linux(
  "timeout and termination cancel admission but retain the lease until Docker settles",
  async () => {
    const h = setup()
    const reap = spyOn(runner, "reapOrphans")
    const check = spyOn(runner, "checkWorkerImage")
    try {
      for (const mode of ["timeout", "stopped"] as const) {
        const gate = Promise.withResolvers<void>()
        reap.mockReturnValue(gate.promise)
        const control = workerSupervisor(
          h.dir,
          enabled,
          mode === "timeout" ? 25 : 5000,
        )
        try {
          const pending = control.start(h.db)
          expect(control.pilot(identity)).toBeUndefined()
          if (mode === "stopped") void control.shutdown()
          expect(await pending).toBe(mode)
          const draining = control.shutdown()
          expect(control.shutdown()).toBe(draining)
          expect(() => workerSupervisor(h.dir, enabled)).toThrow()
          gate.resolve()
          await draining
          expect(control.pilot(identity)).toBeUndefined()
          await expect(control.start(h.db)).rejects.toThrow()
        } finally {
          gate.resolve()
          await control.shutdown()
        }
      }
      expect(check).not.toHaveBeenCalled()
    } finally {
      reap.mockRestore()
      check.mockRestore()
      await h.close()
    }
  },
)

dockerTest(
  "missing pinned image stays unavailable and a restart probes a disposable runner without waking a desktop",
  async () => {
    const h = setup()
    const spies = [
      spyOn(wake, "wakeDesktop").mockRejectedValue(Error("unexpected wake")),
      spyOn(docker, "startDesktop").mockRejectedValue(
        Error("unexpected desktop"),
      ),
      spyOn(docker, "opencodeExec").mockRejectedValue(Error("unexpected exec")),
      spyOn(pages, "ensurePluginPageServer").mockRejectedValue(
        Error("unexpected page"),
      ),
      spyOn(h.db, "touchDesktop"),
    ]
    try {
      const missing = workerSupervisor(h.dir, {
        ...enabled,
        OPEN_BOT_WORKER_IMAGE: `sha256:${"0".repeat(64)}`,
      })
      try {
        expect(await missing.start(h.db)).toBe("image")
        expect(missing.pilot(identity)).toBeUndefined()
      } finally {
        await missing.shutdown()
      }
      for (const [objects, sockets] of [
        [false, true],
        [true, false],
        [true, true],
      ]) {
        const control = workerSupervisor(h.dir, {
          ...enabled,
          OPEN_BOT_DURABLE_OBJECTS: objects ? "1" : "0",
          OPEN_BOT_WEBSOCKETS: sockets ? "1" : "0",
        })
        try {
          expect(await control.start(h.db)).toBe("ready")
          const pilot = required(control.pilot(identity))
          expect(!!pilot.objects).toBe(objects)
          expect(!!pilot.sockets).toBe(objects && sockets)
          // The ordinary dashboard listener never accepts pilot traffic.
          const hub = new Proxy({}, { get: () => () => {} })
          const server = createServer(
            h.db,
            {} as never,
            "127.0.0.1",
            hub as never,
            { port: 0 },
          )
          try {
            for (const route of [management, path]) {
              const res = await fetch(
                `http://127.0.0.1:${server.port}${route}`,
                { redirect: "manual" },
              )
              expect(res.status).toBe(404)
            }
            expect(await connect({ port: required(server.port) }).closed).toBe(
              1006,
            )
          } finally {
            await server.stop(true)
          }
          await control.shutdown()
          expect(pilot.service.stopped.aborted).toBeTrue()
          expect(control.pilot(identity)).toBeUndefined()
        } finally {
          await control.shutdown()
        }
      }
      for (const spy of spies) expect(spy).not.toHaveBeenCalled()
    } finally {
      for (const spy of spies) spy.mockRestore()
      await h.close()
    }
  },
  60000,
)

linux(
  "an adapter that cannot start never becomes eligible for the listener",
  async () => {
    const h = setup()
    const reap = spyOn(runner, "reapOrphans").mockResolvedValue(undefined)
    const check = spyOn(runner, "checkWorkerImage").mockResolvedValue(undefined)
    const launch = spyOn(runner, "launch").mockImplementation(() => {
      throw Error("adapter unavailable")
    })
    const control = workerSupervisor(h.dir, enabled)
    try {
      expect(await control.start(h.db)).toBe("probe")
      expect(control.pilot(identity)).toBeUndefined()
      expect(launch).toHaveBeenCalledTimes(1)
      expect(reap).toHaveBeenCalledTimes(1)
    } finally {
      await control.shutdown()
      launch.mockRestore()
      check.mockRestore()
      reap.mockRestore()
      await h.close()
    }
  },
)

dockerTest(
  "disabling after a crash reaps the exact owned runner even without an image setting",
  async () => {
    const h = setup()
    const lease = required(workerLease(h.dir, true))
    const instance = required(lease.instance)
    lease.release()
    const command = (...args: string[]) => {
      const result = Bun.spawnSync([
        "docker",
        "--host=unix:///var/run/docker.sock",
        ...args,
      ])
      expect(result.exitCode).toBe(0)
      return result.stdout.toString().trim()
    }
    const create = (owner: string) =>
      command(
        "create",
        "--network",
        "none",
        "--pull",
        "never",
        "--label",
        `open-bot.worker=${owner}`,
        image,
      )
    const peer = `${instance}-peer`
    const control = workerSupervisor(h.dir, {})
    try {
      create(instance)
      const other = create(peer)
      expect(await control.start(h.db)).toBe("disabled")
      expect(control.pilot(identity)).toBeUndefined()
      const ids = (owner: string) =>
        command(
          "ps",
          "-aq",
          "--no-trunc",
          "--filter",
          `label=open-bot.worker=${owner}`,
        )
      expect(ids(instance)).toBe("")
      expect(ids(peer)).toBe(other)
    } finally {
      await control.shutdown()
      await runner.reapOrphans(instance)
      await runner.reapOrphans(peer)
      await h.close()
    }
  },
  30000,
)

linux(
  "object storage must be ready before admitting live connections",
  async () => {
    const h = setup()
    const control = workerSupervisor(h.dir, {
      ...enabled,
      OPEN_BOT_DURABLE_OBJECTS: "1",
      OPEN_BOT_WEBSOCKETS: "1",
    })
    const reap = spyOn(runner, "reapOrphans").mockResolvedValue()
    const sql = new Database(h.path)
    sql.exec("DROP TRIGGER worker_room_version_guard")
    sql.close()
    try {
      expect(control.pilot(identity)).toBeUndefined()
      expect(await control.start(h.db)).toBe("storage")
      expect(control.pilot(identity)).toBeUndefined()
    } finally {
      reap.mockRestore()
      await control.shutdown()
      await h.close()
    }
  },
)
