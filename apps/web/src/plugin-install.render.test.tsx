import { afterAll, expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { Plugins } from "./Plugins"
import { parseReceipt, usePluginInstall } from "./plugin-install"
import { PluginsProvider } from "./plugin-ui"

const register = !GlobalRegistrator.isRegistered
if (register) GlobalRegistrator.register({ url: "http://localhost/" })
const environment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean
}
const originalAct = environment.IS_REACT_ACT_ENVIRONMENT
environment.IS_REACT_ACT_ENVIRONMENT = true
afterAll(() => {
  environment.IS_REACT_ACT_ENVIRONMENT = originalAct
  if (register) GlobalRegistrator.unregister()
})

test("removal names the database loss and disable keeps the installation", async () => {
  const original = globalThis.fetch
  const socket = globalThis.WebSocket
  globalThis.WebSocket = class extends EventTarget {
    close() {}
  } as unknown as typeof WebSocket
  const host = document.createElement("div")
  document.body.append(host)
  const root = createRoot(host)
  const writes: string[] = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method && init.method !== "GET")
      writes.push(`${init.method} ${input}`)
    if (init?.method === "DELETE")
      return Response.json({ leftoverSkills: ["notes-index"] })
    if (String(input).endsWith("/notes/preview"))
      return Response.json({
        plugin: { id: "notes", name: "Notes" },
        versions: [],
        version: "2.0.0",
        localPath: "/home/agent/notes",
        permissions: ["Fresh permission"],
        setupCommands: ["fresh-command"],
        reviewDigest: "a".repeat(64),
      })
    return Response.json({
      plugins: [
        {
          id: "installed-notes",
          name: "Notes",
          pluginId: "notes",
          source: "local",
          version: "1.0.0",
          enabled: true,
          permissions: [],
          manifest: {
            dashboard: { database: { tables: [{ name: "entries" }] } },
          },
        },
      ],
      configured: false,
      policy: "manual",
    })
  }) as typeof fetch
  try {
    await act(async () =>
      root.render(
        <PluginsProvider active identity="notes-user">
          <Plugins isAdmin={false} />
        </PluginsProvider>,
      ),
    )
    await act(async () =>
      host.querySelector<HTMLElement>('[aria-label="Remove Notes"]')?.click(),
    )
    const dialog = Array.from(
      document.querySelectorAll('[role="dialog"]'),
    ).find((d) => d.textContent?.includes("Remove Notes?"))
    expect(dialog?.textContent).toContain(
      "permanently deletes its synced database",
    )
    expect(dialog?.textContent).toContain("entries")
    expect(writes).toEqual([])
    await act(async () =>
      Array.from(dialog?.querySelectorAll("button") ?? [])
        .find((b) => b.textContent?.includes("Disable instead"))
        ?.click(),
    )
    expect(writes).toEqual(["POST /api/plugins/installed/notes/disable"])
    await act(async () =>
      host.querySelector<HTMLElement>('[aria-label="Remove Notes"]')?.click(),
    )
    await act(async () =>
      Array.from(
        document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'),
      )
        .find((b) => b.textContent?.includes("Remove permanently"))
        ?.click(),
    )
    expect(host.textContent).toContain("remain in OpenViking: notes-index")
    await act(async () =>
      host
        .querySelector<HTMLElement>('[aria-label="Re-install Notes"]')
        ?.click(),
    )
    const preview = Array.from(
      document.querySelectorAll('[role="dialog"]'),
    ).find((d) => d.textContent?.includes("Install Notes?"))
    expect(preview?.textContent).toContain("Fresh permission")
    expect(preview?.textContent).toContain("fresh-command")
    expect(writes).toHaveLength(2)
  } finally {
    await act(async () => root.unmount())
    host.remove()
    globalThis.WebSocket = socket
    globalThis.fetch = original
  }
})

test("dependency plans show the affected consumer and require a separate override click", async () => {
  const original = globalThis.fetch
  const host = document.createElement("div")
  const root = createRoot(host)
  const writes: Record<string, unknown>[] = []
  const refresh = async () => {}
  function Fixture() {
    const { install, panel } = usePluginInstall("deps", refresh)
    return (
      <>
        <button
          type="button"
          onClick={() =>
            void install({ pluginId: "ledger", rollback: "point" })
          }
        >
          Restore
        </button>
        {panel}
      </>
    )
  }
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body))
    writes.push(body)
    const operation = { id: body.operationId, state: "failed", step: "review" }
    if (writes.length === 2)
      return Response.json({
        operation: { ...operation, state: "completed" },
        plugin: { pluginId: "ledger", version: "1.0.0" },
      })
    return Response.json({
      operation,
      dependencyPlan: {
        digest: "digest",
        rollback: "point",
        changes: [
          {
            id: "ledger",
            version: "1.0.0",
            permissions: ["reads mail"],
            setup: ["prepare"],
            risky: true,
          },
        ],
        conflicts: [
          {
            consumer: "invoice",
            provider: "ledger",
            range: "2.0.0",
            version: "1.0.0",
          },
        ],
      },
    })
  }) as typeof fetch
  try {
    await act(async () => root.render(<Fixture />))
    await act(async () => host.querySelector("button")!.click())
    expect(host.textContent).toContain("invoice requires ledger 2.0.0")
    expect(host.textContent).toContain("reads mail")
    expect(host.textContent).toContain("prepare")
    expect(writes).toHaveLength(1)
    await act(async () =>
      Array.from(host.querySelectorAll("button"))
        .find((b) => b.textContent?.includes("Accept risk"))!
        .click(),
    )
    expect(writes[1]).toMatchObject({
      pluginId: "ledger",
      rollback: "point",
      override: true,
      dependencyDigest: "digest",
    })
    expect(host.textContent).toContain("Installed ledger v1.0.0")
  } finally {
    await act(async () => root.unmount())
    globalThis.fetch = original
    sessionStorage.removeItem("ob.plugin-install:deps")
  }
})

test("rejects a mismatched receipt or completion without a plugin", () => {
  const operation = {
    id: "someone-else",
    state: "completed" as const,
    step: "committed",
  }
  expect(
    parseReceipt(
      { operation, plugin: { pluginId: "demo", version: "1.0.0" } },
      "mine",
    ),
  ).toBeNull()
  expect(parseReceipt({ operation }, operation.id)).toBeNull()
})

test("lost POST response and reload recover via status only, scoped to account", async () => {
  const original = globalThis.fetch
  const host = document.createElement("div")
  const root = createRoot(host)
  let id = ""
  const calls: string[] = []
  let done = false
  let refreshes = 0
  const refresh = async () => {
    refreshes++
  }
  function Fixture({ account }: { account: string }) {
    const { panel, install } = usePluginInstall(account, refresh)
    return (
      <>
        <button
          type="button"
          onClick={() =>
            void install({
              pluginId: "demo",
              version: "1.0.0",
              reviewDigest: "a".repeat(64),
            })
          }
        >
          Install
        </button>
        {panel}
      </>
    )
  }
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push(`${init?.method ?? "GET"} ${String(input)}`)
    if (init?.method === "POST") {
      id = JSON.parse(String(init.body)).operationId
      throw new Error("reply lost")
    }
    return Response.json({
      operation: {
        id,
        state: done ? "completed" : "running",
        step: "writing_skill:demo",
      },
      plugin: done
        ? {
            pluginId: "demo",
            version: "1.0.0",
            warnings: ["Skill failed to sync"],
            init: { ok: false },
          }
        : undefined,
    })
  }) as typeof fetch
  try {
    await act(async () => root.render(<Fixture key="a" account="a" />))
    await act(async () => host.querySelector("button")?.click())
    expect(id).toMatch(/^[0-9a-f]{32}$/)
    expect(host.textContent).toContain("writing_skill:demo")
    await act(async () => root.render(<Fixture key="b" account="b" />))
    expect(host.textContent).not.toContain(id)
    done = true
    await act(async () => root.render(<Fixture key="again" account="a" />))
    expect(host.textContent).toContain("Skill failed to sync")
    expect(host.textContent).toContain("Setup failed")
    expect(refreshes).toBe(1)
    expect(calls.filter((call) => call.startsWith("POST"))).toEqual([
      "POST /api/plugins/install",
    ])
    expect(
      calls
        .slice(1)
        .every((call) => call === `GET /api/plugins/install-status/${id}`),
    ).toBe(true)
  } finally {
    await act(async () => root.unmount())
    sessionStorage.removeItem("ob.plugin-install:a")
    globalThis.fetch = original
  }
})

test("dashboard install panel displays GitHub Release download progress, Resume button on drop, Restart on integrity failure, and SHA-256 verified badge", async () => {
  const original = globalThis.fetch
  const host = document.createElement("div")
  document.body.append(host)
  const root = createRoot(host)
  const sha = "a1b2c3d4".repeat(8)
  const digest = "b".repeat(64)
  const postedBodies: Record<string, unknown>[] = []
  let phase:
    | "downloading"
    | "interrupted"
    | "interrupted_non_resumable"
    | "integrity_failed"
    | "completed" = "downloading"
  let currentId = ""

  const noopRefresh = async () => {}
  function Fixture() {
    const installer = usePluginInstall("resume-acct", noopRefresh, false)
    return (
      <div>
        <button
          type="button"
          onClick={() =>
            void installer.install({
              pluginId: "video-studio",
              version: "2.0.0",
              reviewDigest: digest,
              allowUnreviewed: true,
            })
          }
        >
          start-install
        </button>
        {installer.panel}
      </div>
    )
  }

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (init?.method === "POST" && url === "/api/plugins/install") {
      const body = JSON.parse(String(init.body ?? "{}")) as Record<
        string,
        unknown
      >
      postedBodies.push(body)
      currentId = String(body.operationId ?? "")
      if (phase === "downloading") {
        return Response.json(
          {
            operation: {
              id: currentId,
              state: "running",
              step: "downloading_artifact",
              transfer: {
                phase: "downloading",
                source: "github_release",
                downloadedBytes: 50 * 1024 * 1024,
                totalBytes: 200 * 1024 * 1024,
                resumedFromBytes: 0,
                resumable: true,
                expectedSha256: sha,
              },
              resumeTarget: {
                pluginId: "video-studio",
                version: "2.0.0",
                reviewDigest: digest,
                allowUnreviewed: true,
              },
            },
          },
          { status: 202 },
        )
      }
      if (phase === "completed") {
        return Response.json({
          operation: {
            id: currentId,
            state: "completed",
            step: "committed",
            transfer: {
              phase: "verified",
              source: "github_release",
              downloadedBytes: 200 * 1024 * 1024,
              totalBytes: 200 * 1024 * 1024,
              resumedFromBytes: 50 * 1024 * 1024,
              resumable: true,
              expectedSha256: sha,
              verifiedSha256: sha,
            },
          },
          plugin: { pluginId: "video-studio", version: "2.0.0" },
        })
      }
    }
    if (url.startsWith("/api/plugins/install-status/")) {
      if (phase === "downloading") {
        return Response.json(
          {
            operation: {
              id: currentId,
              state: "running",
              step: "downloading_artifact",
              transfer: {
                phase: "downloading",
                source: "github_release",
                downloadedBytes: 50 * 1024 * 1024,
                totalBytes: 200 * 1024 * 1024,
                resumedFromBytes: 0,
                resumable: true,
                expectedSha256: sha,
              },
              resumeTarget: {
                pluginId: "video-studio",
                version: "2.0.0",
                reviewDigest: digest,
                allowUnreviewed: true,
              },
            },
          },
          { status: 202 },
        )
      }
      if (phase === "interrupted") {
        return Response.json({
          operation: {
            id: currentId,
            state: "failed",
            step: "download_interrupted",
            transfer: {
              phase: "interrupted",
              source: "github_release",
              downloadedBytes: 50 * 1024 * 1024,
              totalBytes: 200 * 1024 * 1024,
              resumedFromBytes: 0,
              resumable: true,
              expectedSha256: sha,
            },
            resumeTarget: {
              pluginId: "video-studio",
              version: "2.0.0",
              reviewDigest: digest,
              allowUnreviewed: true,
            },
          },
          code: "download_interrupted",
          error: "Download interrupted at 50.0 MB / 200.0 MB.",
        })
      }
      if (phase === "interrupted_non_resumable") {
        return Response.json({
          operation: {
            id: currentId,
            state: "failed",
            step: "download_interrupted",
            transfer: {
              phase: "interrupted",
              source: "github_release",
              downloadedBytes: 0,
              totalBytes: 200 * 1024 * 1024,
              resumedFromBytes: 0,
              resumable: false,
              expectedSha256: sha,
            },
            resumeTarget: {
              pluginId: "video-studio",
              version: "2.0.0",
              reviewDigest: digest,
              allowUnreviewed: true,
            },
          },
          code: "download_interrupted",
          error: "Connection dropped before data arrived.",
        })
      }
      if (phase === "integrity_failed") {
        return Response.json({
          operation: {
            id: currentId,
            state: "failed",
            step: "integrity_failed",
            transfer: {
              phase: "integrity_failed",
              source: "github_release",
              downloadedBytes: 200 * 1024 * 1024,
              totalBytes: 200 * 1024 * 1024,
              resumedFromBytes: 50 * 1024 * 1024,
              resumable: false,
              expectedSha256: sha,
              verifiedSha256: null,
            },
            resumeTarget: {
              pluginId: "video-studio",
              version: "2.0.0",
              reviewDigest: digest,
              allowUnreviewed: true,
            },
          },
          code: "artifact_integrity_failed",
          error: "Integrity check failed; partial download discarded.",
        })
      }
    }
    return Response.json({})
  }) as typeof fetch

  try {
    // 1. Downloading state shows GitHub Release + byte progress + percentage
    await act(async () => root.render(<Fixture />))
    await act(async () => {
      host.querySelector("button")?.click()
    })
    expect(host.textContent).toContain("Downloading from GitHub Release")
    expect(host.textContent).toContain("50.0 MB / 200.0 MB (25%)")

    // 2. Reload into interrupted download -> shows Resume download & Restart from scratch
    phase = "interrupted"
    await act(async () => root.render(<Fixture key="reload-1" />))
    expect(host.textContent).toContain("Download interrupted — ready to resume")
    expect(host.textContent).toContain("Partial download saved (50.0 MB / 200.0 MB)")
    const resumeBtn = Array.from(host.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Resume download",
    )
    const restartScratchBtn = Array.from(host.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Restart from scratch",
    )
    expect(resumeBtn).toBeDefined()
    expect(restartScratchBtn).toBeDefined()

    // Clicking Resume download submits without restartDownload and completes with verified SHA-256
    phase = "completed"
    await act(async () => resumeBtn?.click())
    expect(postedBodies.at(-1)).toMatchObject({
      pluginId: "video-studio",
      version: "2.0.0",
      reviewDigest: digest,
      allowUnreviewed: true,
    })
    expect(postedBodies.at(-1)?.restartDownload).toBeUndefined()
    expect(host.textContent).toContain("Integrity verified (GitHub Release, SHA-256:")
    expect(host.textContent).toContain("a1b2c3d4…a1b2c3d4")

    // 3. Reload into integrity_failed -> shows Restart download (NO Resume download button!)
    phase = "integrity_failed"
    await act(async () => root.render(<Fixture key="reload-2" />))
    expect(host.textContent).toContain("SHA-256 integrity check failed")
    expect(
      Array.from(host.querySelectorAll("button")).find(
        (b) => b.textContent?.trim() === "Resume download",
      ),
    ).toBeUndefined()
    const restartBtn = Array.from(host.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Restart download",
    )
    expect(restartBtn).toBeDefined()
    phase = "completed"
    await act(async () => restartBtn?.click())
    expect(postedBodies.at(-1)?.restartDownload).toBe(true)
    // 4. Non-resumable interruption shows Retry download (NO Resume download button!)
    phase = "interrupted_non_resumable"
    await act(async () => root.render(<Fixture key="reload-3" />))
    expect(host.textContent).toContain("Download interrupted")
    expect(
      Array.from(host.querySelectorAll("button")).find(
        (b) => b.textContent?.trim() === "Resume download",
      ),
    ).toBeUndefined()
    expect(
      Array.from(host.querySelectorAll("button")).find(
        (b) => b.textContent?.trim() === "Retry download",
      ),
    ).toBeDefined()
  } finally {
    await act(async () => root.unmount())
    host.remove()
    sessionStorage.removeItem("ob.plugin-install:resume-acct")
    globalThis.fetch = original
  }
})
