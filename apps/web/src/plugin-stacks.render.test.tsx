import { afterAll, expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { act } from "react"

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

const { createRoot } = await import("react-dom/client")
const { PluginStacks } = await import("./PluginStacks")

const flush = (ms = 35) =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms))
  })

test("PluginStacks renders installed/saved/market stacks, setupCommands, unreviewed trust gating, async polling install, and workflowGuide details", async () => {
  const originalFetch = globalThis.fetch
  const dispatched: string[] = []
  const onTour = (e: Event) => {
    dispatched.push((e as CustomEvent).detail?.id)
  }
  window.addEventListener("ob-tour", onTour)

  let pollCount = 0
  let deleteCalled = false
  let installPayload: Record<string, unknown> | null = null

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.includes("/api/plugin-stacks/market")) {
      return Response.json({
        stacks: [
          {
            id: "podcast-studio",
            name: "Podcast Studio",
            version: "1.0.0",
            description: "Record, transcribe, and publish podcasts.",
            author: "community",
            category: "media",
            tags: ["audio"],
            icon: "🎙️",
            pluginCount: 2,
            hasTour: true,
            hasPaid: true,
            hasUnreviewed: true,
            downloads: 42,
          },
        ],
      })
    }
    if (url.includes("/api/plugin-stacks/preview")) {
      return Response.json({
        source: "marketplace",
        preview: {
          stack: {
            id: "podcast-studio",
            name: "Podcast Studio",
            version: "1.0.0",
            description: "Record, transcribe, and publish podcasts.",
            author: "community",
            icon: "🎙️",
            hasTour: true,
            tourCount: 1,
          },
          policy: "manual",
          stackReviewDigest: "a".repeat(64),
          members: [
            {
              pluginId: "audio-rec",
              name: "Audio Recorder",
              requestedVersion: null,
              resolvedVersion: "1.0.0",
              installedVersion: null,
              optional: false,
              role: "Capture audio",
              status: "unreviewed",
              unreviewed: true,
              needsMessageConsent: false,
              securityStatus: "unreviewed",
              priceCents: null,
              checkoutUrl: null,
              permissions: ["desktop files"],
              setupCommands: ["apt-get install -y ffmpeg"],
              trust: { version: "1.0.0", trustworthy: 12, untrustworthy: 1 },
            },
            {
              pluginId: "pro-master",
              name: "Pro Mastering",
              requestedVersion: null,
              resolvedVersion: "1.0.0",
              installedVersion: null,
              optional: true,
              role: "Optional paid mastering",
              status: "needs_purchase",
              unreviewed: false,
              needsMessageConsent: false,
              securityStatus: "pass",
              priceCents: 999,
              checkoutUrl: "https://market.example/plugins/pro-master",
              permissions: [],
              setupCommands: [],
              error: "purchase required on the marketplace before installing",
            },
          ],
          aggregatedPermissions: ["desktop files"],
          aggregatedSetupCommands: [
            { pluginId: "audio-rec", command: "apt-get install -y ffmpeg" },
          ],
          hasUnreviewed: true,
          hasMessageConsent: false,
          hasPaidUnlicensed: true,
          hasBlockers: false,
          requiresConfirmation: true,
          tours: [
            {
              id: "stack.podcast-studio.workflow",
              title: "Podcast workflow",
              stepCount: 4,
              trigger: "install",
            },
          ],
        },
      })
    }
    if (url.includes("/api/plugin-stacks/install-status/")) {
      pollCount++
      return Response.json({
        operation: {
          id: "stack-op-1",
          stackId: "podcast-studio",
          state: "completed",
          steps: [
            {
              pluginId: "audio-rec",
              name: "Audio Recorder",
              version: "1.0.0",
              state: "completed",
            },
          ],
          installedStack: {
            id: "podcast-studio",
            parsedTours: [
              {
                id: "stack.podcast-studio.workflow",
                version: 1,
                title: "Podcast workflow",
                group: "stack",
                steps: [],
              },
            ],
          },
        },
      })
    }
    if (url.includes("/api/plugin-stacks/install") && init?.method === "POST") {
      installPayload = JSON.parse(String(init.body ?? "{}"))
      return Response.json(
        {
          operation: {
            id: "stack-op-1",
            stackId: "podcast-studio",
            state: "running",
            steps: [
              {
                pluginId: "audio-rec",
                name: "Audio Recorder",
                version: "1.0.0",
                state: "running",
              },
            ],
          },
        },
        { status: 202 },
      )
    }
    if (url.includes("/api/plugin-stacks/saved-one") && init?.method === "DELETE") {
      deleteCalled = true
      return Response.json({ ok: true })
    }
    return Response.json({
      marketplaceConfigured: true,
      authored: [
        {
          id: "saved-one",
          source: "authored",
          createdAt: 1,
          updatedAt: 1,
          manifest: {
            schemaVersion: 1,
            id: "saved-one",
            name: "Saved Stack",
            version: "1.0.0",
            description: "My draft stack",
            author: "alice",
            category: "tools",
            tags: ["ops"],
            workflowGuide: "## Step 1\nOpen Alpha first.",
            plugins: [{ pluginId: "alpha", role: "Primary tool" }],
          },
        },
      ],
      installed: [
        {
          id: "market-desk",
          source: "marketplace",
          installedVersion: "1.0.0",
          installedAt: 1,
          updatedAt: 1,
          manifest: {
            schemaVersion: 1,
            id: "market-desk",
            name: "Market Desk",
            version: "1.0.0",
            description: "Equities + notes workflow.",
            author: "alice",
            category: "finance",
            tags: [],
            icon: "📈",
            workflowGuide: "## Market Desk Guide\nReview watchlist daily.",
            plugins: [{ pluginId: "stock-desk" }],
          },
          selectedPlugins: ["stock-desk"],
          originatedPlugins: ["stock-desk"],
          parsedTours: [
            {
              id: "stack.market-desk.workflow",
              version: 1,
              title: "Market Desk Tour",
              group: "stack",
              stack: "market-desk",
              steps: [
                {
                  id: "s1",
                  page: "/apps",
                  title: "Apps",
                  description: "Start",
                },
              ],
            },
          ],
          drift: { status: "ready", missingPlugins: [], disabledPlugins: [] },
        },
      ],
    })
  }) as unknown as typeof fetch

  const container = document.createElement("div")
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    await act(async () => {
      root.render(
        <PluginStacks fr={false} onPluginsChanged={async () => {}} />,
      )
    })
    await flush(250)

    expect(container.textContent).toContain("Market Desk")
    expect(container.textContent).toContain("Podcast Studio")

    // Workflow tour launches from installed card
    const tourBtn = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Start workflow tour"),
    )
    await act(async () => {
      tourBtn!.click()
    })
    expect(dispatched).toEqual(["stack.market-desk.workflow"])

    // Details dialog renders workflowGuide Markdown
    const detailsBtn = [...container.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Details",
    )
    await act(async () => {
      detailsBtn!.click()
    })
    await flush()
    expect(document.body.textContent).toContain("Market Desk Guide")
    const closeDetails = [...document.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Close",
    )
    await act(async () => {
      closeDetails!.click()
    })

    // Delete saved stack requires confirmation dialog before DELETE fires
    const delBtn = [...container.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Delete",
    )
    await act(async () => {
      delBtn!.click()
    })
    await flush()
    expect(deleteCalled).toBe(false)
    const delDialog = document.querySelector('[role="dialog"][data-ob-ui-protected="true"]')
    expect(delDialog).toBeTruthy()
    expect(delDialog?.getAttribute("aria-labelledby")).toBeTruthy()
    expect(document.body.textContent).toContain("Delete Saved Stack")
    expect(document.body.textContent).toContain('Delete saved stack "Saved Stack"')
    const cancelDel = [...document.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Cancel",
    )
    await act(async () => {
      cancelDel!.click()
    })

    // Open preflight preview dialog for marketplace stack
    const previewBtn = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Preview & Install"),
    )
    await act(async () => {
      previewBtn!.click()
    })
    await flush()

    // Displays setupCommands, community trust, price, Marketplace purchase link, and uiProtected dialog
    const installDialog = document.querySelector('[role="dialog"][data-ob-ui-protected="true"]')
    expect(installDialog).toBeTruthy()
    expect(installDialog?.getAttribute("aria-labelledby")).toBeTruthy()
    expect(document.body.textContent).toContain("apt-get install -y ffmpeg")
    expect(document.body.textContent).toContain("12 trustworthy")
    expect(document.body.textContent).toContain("$9.99")
    expect(document.body.textContent).toContain("Buy on Marketplace")

    // Uncheck optional paid plugin so blockers clear, then check unreviewed consent
    const optBox = document.querySelector<HTMLInputElement>(
      'input[aria-label*="Pro Mastering"]',
    )
    expect(optBox).toBeTruthy()
    await act(async () => {
      optBox!.click()
    })

    const installBtn = [...document.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Install Stack",
    ) as HTMLButtonElement
    // Still disabled until unreviewed checkbox is checked
    expect(installBtn.disabled).toBe(true)

    const unreviewedBoxes = [...document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]
    const unreviewedBox = unreviewedBoxes.at(-1)!
    await act(async () => {
      unreviewedBox.click()
    })
    expect(installBtn.disabled).toBe(false)

    // Execute async install and poll until completed
    await act(async () => {
      installBtn.click()
    })
    await flush(750)
    expect(installPayload).toBeTruthy()
    expect(installPayload!["async"]).toBe(true)
    expect(installPayload!["allowUnreviewed"]).toBe(true)
    expect(installPayload!["excludePlugins"]).toEqual(["pro-master"])
    expect(pollCount).toBeGreaterThanOrEqual(1)
    expect(document.body.textContent).toContain("Stack installed successfully.")
  } finally {
    await act(async () => {
      root.unmount()
    })
    container.remove()
    window.removeEventListener("ob-tour", onTour)
    globalThis.fetch = originalFetch
  }
})

test("PluginStacks renders French copy cleanly", async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async () =>
    Response.json({
      marketplaceConfigured: false,
      authored: [],
      installed: [],
    })) as unknown as typeof fetch

  const container = document.createElement("div")
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    await act(async () => {
      root.render(<PluginStacks fr={true} onPluginsChanged={async () => {}} />)
    })
    await flush()
    expect(container.textContent).toContain("Packs d’extensions")
    expect(container.textContent).toContain("Créer un pack")
  } finally {
    await act(async () => {
      root.unmount()
    })
    container.remove()
    globalThis.fetch = originalFetch
  }
})
