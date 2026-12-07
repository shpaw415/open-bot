import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openDatabase } from "@open-bot/db"
import { HttpError } from "./http-error"
import { installReceipt, startInstall } from "./plugin-install-receipts"

const id = "1234567890abcdef"
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "install-receipt-"))
  const path = join(root, "db.sqlite")
  return { root, path, db: openDatabase(path) }
}
async function terminal(
  db: ReturnType<typeof openDatabase>,
  user = "a",
  op = id,
) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const body = await installReceipt(db, user, op).json()
    if (body.operation.state !== "running") return body
    await Bun.sleep(1)
  }
  throw new Error("install did not settle")
}

test("slow disconnected installs retain progress, run once, and persist a safe final receipt", async () => {
  const { db, root, path } = fixture()
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  let calls = 0
  const input = {
    path: "/home/agent/plugins/demo",
    confirm: true,
    settings: { token: "never-store-this" },
  }
  const run = async (progress: (step: string) => void) => {
    calls++
    progress("writing_skill:demo")
    await gate
    return Response.json({
      plugin: {
        pluginId: "demo",
        version: "1.0.0",
        source: "local",
        name: "Demo",
        settings: input.settings,
        manifest: { secrets: "never-store-this" },
        init: { ok: false, output: "never-store-this" },
        page: { attempted: true, running: false, error: "health check failed" },
      },
    })
  }
  // Use a real socket with an idle timeout shorter than the blocked job.
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 1,
    fetch(req) {
      return req.method === "POST"
        ? startInstall(db, "a", id, input, run)
        : installReceipt(db, "a", id)
    },
  })
  try {
    const accepted = await fetch(server.url, { method: "POST" })
    expect(accepted.status).toBe(202)
    expect((await accepted.json()).operation.id).toBe(id)
    await Bun.sleep(1100)
    const progress = await fetch(server.url)
    expect((await progress.json()).operation).toMatchObject({
      state: "running",
      step: "writing_skill:demo",
    })
    expect(startInstall(db, "a", id, input, run).status).toBe(202)
    expect(startInstall(db, "a", id, { path: "different" }, run).status).toBe(
      409,
    )
    expect(
      startInstall(db, "a", "different-operation", input, run).status,
    ).toBe(409)
    expect(installReceipt(db, "other-user", id).status).toBe(404)
    release()
    const done = await terminal(db)
    expect(done.operation).toMatchObject({
      state: "completed",
      httpStatus: 200,
    })
    expect(done.plugin.init).toEqual({ ok: false })
    expect(done.plugin.page.running).toBe(false)
    expect(done.plugin.warnings).toEqual([])
    expect(calls).toBe(1)
    expect(JSON.stringify(done)).not.toContain("never-store-this")
    expect(db.getSetting("plugin_install_receipts:a")).not.toContain(
      "never-store-this",
    )
    const reopened = openDatabase(path)
    expect(
      (await installReceipt(reopened, "a", id).json()).operation.state,
    ).toBe("completed")
    startInstall(db, "a", id, input, run)
    expect(calls).toBe(1)
  } finally {
    release()
    server.stop(true)
    rmSync(root, { force: true, recursive: true })
  }
})

test("failed steps, consent, and interrupted jobs never become successful installs", async () => {
  const { db, root } = fixture()
  try {
    startInstall(db, "a", id, {}, async (progress) => {
      progress("syncing_tools")
      throw new HttpError(502, "copy verification failed", "tool_sync")
    })
    expect(await terminal(db)).toMatchObject({
      error: "copy verification failed",
      code: "tool_sync",
      operation: { state: "failed", step: "syncing_tools", httpStatus: 502 },
    })
    const consentId = "confirmation-operation"
    startInstall(db, "a", consentId, {}, async () =>
      Response.json(
        { needsConfirm: true, permissions: ["skills"] },
        { status: 409 },
      ),
    )
    expect(await terminal(db, "a", consentId)).toMatchObject({
      needsConfirm: true,
      operation: { state: "failed", httpStatus: 409 },
    })
    const rows = JSON.parse(db.getSetting("plugin_install_receipts:a") ?? "[]")
    rows[0].epoch = "previous-process"
    rows[0].state = "running"
    rows[0].step = "running_setup_commands"
    db.setSetting("plugin_install_receipts:a", JSON.stringify(rows))
    expect(await installReceipt(db, "a", id).json()).toMatchObject({
      code: "install_interrupted",
      operation: { state: "unknown", step: "running_setup_commands" },
    })
  } finally {
    rmSync(root, { force: true, recursive: true })
  }
})
