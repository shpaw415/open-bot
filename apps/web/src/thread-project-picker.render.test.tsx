import { DashboardTextProvider } from "./dashboard-language"
import { GlobalRegistrator } from "@happy-dom/global-registrator"

const registered = !GlobalRegistrator.isRegistered
if (registered) GlobalRegistrator.register({ url: "http://localhost/" })
;(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT =
  true

import { afterAll, expect, test } from "bun:test"
import { act, type ReactElement } from "react"
import type { UserVikingProject } from "./api"

const { createRoot } = await import("react-dom/client")
const { ThreadProjectPicker } = await import("./ThreadProjectPicker")

afterAll(async () => {
  if (registered) await GlobalRegistrator.unregister()
})

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function flush(ms = 30) {
  await act(async () => {
    await sleep(ms)
  })
}

const BILLING: UserVikingProject = {
  id: "p-billing",
  slug: "billing",
  name: "Billing",
  description: "",
  visibility: "company",
  role: "viewer",
  canWrite: false,
  canDelete: false,
  canAdmin: false,
  archived: false,
  uri: "viking://resources/projects/billing",
}

const CORE: UserVikingProject = {
  id: "p-core",
  slug: "core",
  name: "Core API",
  description: "",
  visibility: "restricted",
  role: "editor",
  canWrite: true,
  canDelete: false,
  canAdmin: false,
  archived: false,
  uri: "viking://resources/projects/core",
}

const subscribe = () => () => {}

function mount(ui: ReactElement) {
  const container = document.createElement("div")
  document.body.appendChild(container)
  const root = createRoot(container)
  act(() => {
    root.render(ui)
  })
  return {
    container,
    rerender: (next: ReactElement) => {
      act(() => {
        root.render(next)
      })
    },
    cleanup: () => {
      act(() => root.unmount())
      container.remove()
    },
  }
}

function selectEl(container: HTMLElement): HTMLSelectElement {
  const el = container.querySelector<HTMLSelectElement>(
    'select[name="thread-viking-project"]',
  )
  if (!el) throw new Error("project select not found")
  return el
}

function selectedLabel(container: HTMLElement): string {
  const el = selectEl(container)
  return el.selectedOptions[0]?.textContent ?? ""
}

function optionTexts(container: HTMLElement): string[] {
  return [...selectEl(container).options].map((o) => o.textContent ?? "")
}

async function pick(container: HTMLElement, value: string) {
  const el = selectEl(container)
  await act(async () => {
    el.value = value
    el.dispatchEvent(new Event("change", { bubbles: true }))
  })
  await flush()
}

test("renders nothing outside team mode and cleans up when shared flips off", async () => {
  const { container, rerender, cleanup } = mount(
    <ThreadProjectPicker
      shared
      projects={[BILLING]}
      draftValue=""
      onDraftChange={() => {}}
      subscribe={subscribe}
    />,
  )
  try {
    await flush()
    expect(selectEl(container).tagName).toBe("SELECT")
    rerender(
      <ThreadProjectPicker
        shared={false}
        projects={[BILLING]}
        draftValue=""
        onDraftChange={() => {}}
        subscribe={subscribe}
      />,
    )
    await flush()
    expect(container.innerHTML).toBe("")
  } finally {
    cleanup()
  }
})

test("a draft pick is kept by the caller, supports custom emptyLabel, and renders nothing with 0 active projects", async () => {
  const picks: string[] = []
  const { container, rerender, cleanup } = mount(
    <ThreadProjectPicker
      shared
      projects={[BILLING]}
      draftValue=""
      emptyLabel="Aucun projet"
      onDraftChange={(slug) => picks.push(slug)}
      subscribe={subscribe}
    />,
  )
  try {
    await flush()
    expect(container.textContent).toContain("Projet")
    expect(selectedLabel(container)).toBe("Aucun projet")
    await pick(container, "billing")
    expect(picks).toEqual(["billing"])

    rerender(
      <ThreadProjectPicker
        shared
        projects={[{ ...BILLING, archived: true }]}
        draftValue=""
        onDraftChange={(slug) => picks.push(slug)}
        subscribe={subscribe}
      />,
    )
    await flush()
    expect(container.innerHTML).toBe("")
  } finally {
    cleanup()
  }
})

test("draft mode with a matching folder project selects the folder option without dropping or duplicating it", async () => {
  const picks: string[] = []
  const { container, cleanup } = mount(
    <ThreadProjectPicker
      shared
      projects={[BILLING, CORE]}
      draftValue="billing"
      folderDefault={{ slug: "billing", name: "Billing", archived: true }}
      onDraftChange={(slug) => picks.push(slug)}
      subscribe={subscribe}
    />,
  )
  try {
    await flush()
    expect(selectEl(container).value).toBe("__folder__")
    expect(selectedLabel(container)).toBe(
      "Projet du dossier : Billing (archivé · lecture seule)",
    )
    expect(optionTexts(container)).toEqual([
      "Projet du dossier : Billing (archivé · lecture seule)",
      "Core API (éditeur)",
    ])
    expect(optionTexts(container).join(" ")).not.toContain("read-only")
    await pick(container, "core")
    expect(picks).toEqual(["core"])
  } finally {
    cleanup()
  }
})

test("draft mode overridden inside a project folder never duplicates the folder project, and keepWhenEmpty stays visible when clearing an archived project", async () => {
  const { container, rerender, cleanup } = mount(
    <ThreadProjectPicker
      shared
      projects={[BILLING, CORE]}
      draftValue="core"
      folderDefault={{ slug: "billing", name: "Billing", archived: false }}
      onDraftChange={() => {}}
      subscribe={subscribe}
    />,
  )
  try {
    await flush()
    expect(selectEl(container).value).toBe("core")
    expect(optionTexts(container)).toEqual([
      "Projet du dossier : Billing (équipe)",
      "Core API (éditeur)",
    ])

    rerender(
      <ThreadProjectPicker
        shared
        projects={[{ ...BILLING, archived: true }]}
        draftValue=""
        emptyLabel="Aucun projet"
        keepWhenEmpty
        onDraftChange={() => {}}
        subscribe={subscribe}
      />,
    )
    await flush()
    expect(selectedLabel(container)).toBe("Aucun projet")
    expect(selectEl(container).disabled).toBe(true)
  } finally {
    cleanup()
  }
})

test("an overridden thread in a project folder returns to the folder default when cleared", async () => {
  const calls: { method: string; path: string; body?: string }[] = []
  let overridden = true
  const realFetch = globalThis.fetch
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost")
    calls.push({
      method: init?.method ?? "GET",
      path: url.pathname,
      body: typeof init?.body === "string" ? init.body : undefined,
    })
    if (init?.method === "PUT") {
      const parsed = JSON.parse(String(init.body ?? "{}")) as {
        project: string | null
      }
      overridden = parsed.project !== null
      return Promise.resolve(Response.json({ ok: true, project: null }))
    }
    const active = overridden ? CORE : BILLING
    return Promise.resolve(
      Response.json({
        shared: true,
        project: {
          id: active.id,
          slug: active.slug,
          name: active.name,
          role: active.role,
          canWrite: active.canWrite,
          uri: active.uri,
        },
        inherited: !overridden,
        folder: {
          id: "d1",
          name: "Billing team",
          project: {
            slug: BILLING.slug,
            name: BILLING.name,
            role: BILLING.role,
            canWrite: false,
            archived: false,
          },
        },
      }),
    )
  }) as unknown as typeof fetch
  const { container, cleanup } = mount(
    <ThreadProjectPicker
      sessionId="ses_2"
      shared
      projects={[BILLING, CORE]}
      subscribe={subscribe}
    />,
  )
  try {
    await flush()
    expect(selectEl(container).value).toBe("core")
    expect(optionTexts(container)).toEqual([
      "Projet du dossier : Billing (équipe)",
      "Core API (éditeur)",
    ])
    await pick(container, "__folder__")
    expect(calls.filter((c) => c.method === "PUT")).toEqual([
      {
        method: "PUT",
        path: "/api/threads/ses_2/viking-project",
        body: JSON.stringify({ project: null }),
      },
    ])
    expect(selectEl(container).value).toBe("__folder__")
    expect(selectedLabel(container)).toBe("Projet du dossier : Billing (équipe)")
  } finally {
    cleanup()
    globalThis.fetch = realFetch
  }
})

test("initial load stays disabled until GET resolves, and existing thread with 0 active projects shows disabled empty state", async () => {
  let resolveGet: ((res: Response) => void) | null = null
  const realFetch = globalThis.fetch
  globalThis.fetch = (() =>
    new Promise<Response>((resolve) => {
      resolveGet = resolve
    })) as unknown as typeof fetch
  const { container, cleanup } = mount(
    <ThreadProjectPicker
      sessionId="ses_init"
      shared
      projects={[]}
      subscribe={subscribe}
    />,
  )
  try {
    expect(selectEl(container).disabled).toBe(true)
    expect(selectedLabel(container)).toBe("Chargement…")
    await act(async () => {
      resolveGet?.(Response.json({ shared: true, project: null }))
    })
    await flush()
    expect(selectEl(container).disabled).toBe(true)
    expect(selectedLabel(container)).toBe("Aucun projet disponible")
  } finally {
    cleanup()
    globalThis.fetch = realFetch
  }
})

test("a change event during a write never leaves the picker disabled, and PUT errors render outside the pick row", async () => {
  let listener: ((event: { type?: string }) => void) | null = null
  let resolvePut: ((res: Response) => void) | null = null
  let failNextPut = false
  const realFetch = globalThis.fetch
  globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "PUT") {
      if (failNextPut) {
        return Promise.resolve(
          new Response(JSON.stringify({ error: "access denied" }), {
            status: 403,
          }),
        )
      }
      return new Promise<Response>((resolve) => {
        resolvePut = resolve
      })
    }
    return Promise.resolve(
      Response.json({
        shared: true,
        project: {
          id: BILLING.id,
          slug: BILLING.slug,
          name: BILLING.name,
          role: BILLING.role,
          canWrite: false,
          uri: BILLING.uri,
        },
        inherited: false,
        folder: null,
      }),
    )
  }) as unknown as typeof fetch
  const { container, cleanup } = mount(
    <ThreadProjectPicker
      sessionId="ses_3"
      shared
      projects={[BILLING, CORE]}
      subscribe={(fn) => {
        listener = fn
        return () => {
          listener = null
        }
      }}
    />,
  )
  try {
    await flush()
    await pick(container, "__all__")
    expect(selectEl(container).disabled).toBe(true)
    await act(async () => {
      listener?.({ type: "threads.changed" })
    })
    await flush()
    expect(selectEl(container).disabled).toBe(true)
    await act(async () => {
      resolvePut?.(Response.json({ ok: true, project: null }))
    })
    await flush(60)
    expect(selectEl(container).disabled).toBe(false)

    // PUT failure shows error beneath the row and re-enables the control.
    failNextPut = true
    await pick(container, "core")
    expect(selectEl(container).disabled).toBe(false)
    expect(container.textContent).toContain("access denied")
    expect(
      container.querySelector(".ob-blank-pick")?.textContent,
    ).not.toContain("access denied")
  } finally {
    cleanup()
    globalThis.fetch = realFetch
  }
})

test("switching sessionId during an in-flight PUT never locks or overwrites the new thread", async () => {
  let resolvePut: ((res: Response) => void) | null = null
  const realFetch = globalThis.fetch
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input), "http://localhost").pathname
    if (init?.method === "PUT") {
      return new Promise<Response>((resolve) => {
        resolvePut = resolve
      })
    }
    const project = path.includes("ses_a") ? BILLING : CORE
    return Promise.resolve(
      Response.json({
        shared: true,
        project: {
          id: project.id,
          slug: project.slug,
          name: project.name,
          role: project.role,
          canWrite: project.canWrite,
          uri: project.uri,
        },
        inherited: false,
        folder: null,
      }),
    )
  }) as unknown as typeof fetch
  const { container, rerender, cleanup } = mount(
    <ThreadProjectPicker
      sessionId="ses_a"
      shared
      projects={[BILLING, CORE]}
      subscribe={subscribe}
    />,
  )
  try {
    await flush()
    expect(selectEl(container).value).toBe("billing")
    await pick(container, "__all__")
    expect(selectEl(container).disabled).toBe(true)

    rerender(
      <ThreadProjectPicker
        sessionId="ses_b"
        shared
        projects={[BILLING, CORE]}
        subscribe={subscribe}
      />,
    )
    await flush()
    expect(selectEl(container).disabled).toBe(false)
    expect(selectEl(container).value).toBe("core")

    // Stale PUT for ses_a resolves late — must not overwrite ses_b or re-lock.
    await act(async () => {
      resolvePut?.(Response.json({ ok: true, project: null }))
    })
    await flush()
    expect(selectEl(container).disabled).toBe(false)
    expect(selectEl(container).value).toBe("core")
  } finally {
    cleanup()
    globalThis.fetch = realFetch
  }
})

test("a failed read is named outside the pick row even with no active projects", async () => {
  const realFetch = globalThis.fetch
  globalThis.fetch = (() =>
    Promise.resolve(
      new Response(JSON.stringify({ error: "upstream" }), { status: 500 }),
    )) as unknown as typeof fetch
  const { container, cleanup } = mount(
    <ThreadProjectPicker
      sessionId="ses_4"
      shared
      projects={[]}
      subscribe={subscribe}
    />,
  )
  try {
    await flush()
    expect(container.textContent).toContain(
      "Impossible de lire le projet associé",
    )
    const row = container.querySelector(".ob-blank-pick")
    expect(row?.textContent).not.toContain(
      "Impossible de lire le projet associé",
    )
    expect(selectedLabel(container)).toBe("Projet indisponible")
    expect(selectEl(container).disabled).toBe(true)
  } finally {
    cleanup()
    globalThis.fetch = realFetch
  }
})

test("renders local projects outside team mode and groups team + local projects when both exist", async () => {
  const picks: string[] = []
  const LOCAL_APP = {
    id: "loc-1",
    name: "Maza Local",
    path: "/home/agent/workspace/maza-local",
    category: "general" as const,
  }
  const LOCAL_PLUGIN = {
    id: "loc-2",
    name: "My Plugin",
    path: "/home/agent/plugins-create/my-plugin",
    category: "plugins" as const,
  }
  const { container, rerender, cleanup } = mount(
    <ThreadProjectPicker
      shared={false}
      projects={[BILLING]}
      localProjects={[LOCAL_APP, LOCAL_PLUGIN]}
      draftValue=""
      onDraftChange={(ref) => picks.push(ref)}
      subscribe={subscribe}
    />,
  )
  try {
    await flush()
    // Outside team mode, only local projects appear (with compact paths, no optgroups needed)
    expect(container.querySelectorAll("optgroup").length).toBe(0)
    expect(optionTexts(container)).toEqual([
      "Aucun projet",
      "Maza Local — ~/workspace/maza-local",
      "My Plugin · extension — ~/plugins-create/my-plugin",
    ])
    // Proper <label htmlFor> association
    const select = selectEl(container)
    const label = container.querySelector<HTMLLabelElement>(
      "label.ob-blank-pick-label",
    )
    expect(label?.getAttribute("for")).toBe(select.id)
    await pick(container, "local:loc-1")
    expect(picks).toEqual(["local:loc-1"])

    rerender(
      <DashboardTextProvider base="en">
        <ThreadProjectPicker
          shared={false}
          projects={[BILLING]}
          localProjects={[LOCAL_PLUGIN]}
          draftValue=""
          onDraftChange={(ref) => picks.push(ref)}
          subscribe={subscribe}
        />
      </DashboardTextProvider>,
    )
    await flush()
    expect(optionTexts(container)).toEqual([
      "No project",
      "My Plugin · plugin — ~/plugins-create/my-plugin",
    ])
    // When both team and local projects exist, they are cleanly grouped
    rerender(
      <ThreadProjectPicker
        shared
        projects={[BILLING, CORE]}
        localProjects={[LOCAL_APP]}
        draftValue="local:loc-1"
        onDraftChange={(ref) => picks.push(ref)}
        subscribe={subscribe}
      />,
    )
    await flush()
    const groups = [...container.querySelectorAll("optgroup")].map((g) =>
      g.getAttribute("label"),
    )
    expect(groups).toEqual(["Projets d’équipe", "Projets locaux"])
    expect(selectEl(container).value).toBe("local:loc-1")
    expect(container.textContent).toContain("~/workspace/maza-local")
    expect(selectEl(container).getAttribute("aria-describedby")).toBeTruthy()

    // Even when the only team project is already inherited from the folder,
    // local projects stay explicitly grouped under "Projets locaux".
    rerender(
      <ThreadProjectPicker
        shared
        projects={[BILLING]}
        localProjects={[LOCAL_APP]}
        draftValue=""
        folderDefault={{
          slug: "billing",
          name: "Billing",
          archived: false,
          kind: "team",
        }}
        onDraftChange={(ref) => picks.push(ref)}
        subscribe={subscribe}
      />,
    )
    await flush()
    expect(
      [...container.querySelectorAll("optgroup")].map((g) =>
        g.getAttribute("label"),
      ),
    ).toEqual(["Projets locaux"])

    // A deleted local project in draft mode uses draftFallbackName rather than raw local:<id>
    rerender(
      <ThreadProjectPicker
        shared={false}
        projects={[]}
        localProjects={[]}
        draftValue="local:gone-1"
        draftFallbackName="Ancien Projet"
        keepWhenEmpty
        onDraftChange={(ref) => picks.push(ref)}
        subscribe={subscribe}
      />,
    )
    await flush()
    expect(selectedLabel(container)).toBe("Ancien Projet (local · supprimé)")
  } finally {
    cleanup()
  }
})
