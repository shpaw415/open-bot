import { afterAll, expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { act } from "react"
import {
  projectDir,
  projectName,
  resolveCustomProjectPath,
  slugifyName,
} from "../../../control/src/projects"
import { PaneNavContext } from "../back-nav"
import { ensureDesktopReady } from "../api"
import { Projects, projectDraft } from "./Projects"

const ownsDom = !GlobalRegistrator.isRegistered
if (ownsDom) GlobalRegistrator.register({ url: "http://localhost/" })
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const { createRoot } = await import("react-dom/client")
afterAll(async () => {
  if (ownsDom) await GlobalRegistrator.unregister()
})

test("project deep link waits for one shared wake and retries a failed boot before listing", async () => {
  const old = globalThis.fetch
  const pending = Promise.withResolvers<Response>()
  const host = document.body.appendChild(document.createElement("div"))
  const root = createRoot(host)
  let starts = 0
  let lists = 0
  let checks = 0
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const path = String(input)
    if (path === "/api/projects") return Response.json({projects: [{id:"demo", name:"Demo", path:"/home/agent/workspace/demo", createdAt:5}]})
    if (path === "/api/desktop/start") {
      starts++
      return Response.json({phase:"starting"})
    }
    if (path === "/api/desktop") {
      checks++
      if (checks === 2) return pending.promise
      return Response.json({phase: starts === 2 ? "running" : "sleeping"})
    }
    if (path.startsWith("/api/projects/demo/files?")) {
      lists++
      return Response.json({ error: "listing failed" }, {status:502})
    }
    throw new Error(path)
  }) as typeof fetch
  try {
    await act(async () => root.render(
      <PaneNavContext.Provider value={{pathname:"/projects",active:true,search:"?id=demo",backOr:()=>{},pushSearch:()=>true}}>
        <Projects />
      </PaneNavContext.Provider>,
    ))
    expect(host.textContent).toContain("Démarrage du bureau")
    expect(host.querySelector("[data-dashboard-ready]")).toBeNull()
    expect(starts).toBe(1)
    const joined = ensureDesktopReady().catch((e) => e.message)
    await act(async () => pending.resolve(Response.json({phase:"sleeping",error:"boot failed"})))
    expect(await joined).toBe("boot failed")
    expect(host.textContent).toContain("boot failed")
    expect(lists).toBe(0)
    await act(async () => host.querySelector("button")?.click())
    expect(starts).toBe(2)
    expect(lists).toBe(1)
    expect(host.textContent).toContain("listing failed")
    expect(host.querySelector("[data-dashboard-ready]")).toBeTruthy()
  } finally {
    await act(async () => root.unmount())
    host.remove()
    globalThis.fetch = old
  }
})

test("folder preview follows server slug limits and rejects invalid existing paths", () => {
  const name = `${"a".repeat(63)}  test`
  const draft = projectDraft(name, "")
  expect(`/home/agent/workspace/${draft.slug}`).toBe(
    projectDir(slugifyName(projectName(name) ?? "") ?? ""),
  )
  expect(projectDraft("", "~/workspace/demo/").path).toBe(
    "/home/agent/workspace/demo",
  )
  for (const path of [
    "/home/agent/../test",
    "/home/agent",
    "/tmp/test",
    "/home/agent/a//b",
    "/home/agent/plugins-create/site",
  ])
    expect(!projectDraft("", path).error).toBe(!!resolveCustomProjectPath(path))
})

test("refresh wins over slow list and opening a project clears the previous file", async () => {
  const old = globalThis.fetch
  const slow = Promise.withResolvers<Response>()
  let first = true
  const changes: unknown[] = []
  const host = document.body.appendChild(document.createElement("div"))
  const root = createRoot(host)
  const result = () =>
    Response.json({
      canCreateShared: true,
      projects: [
        {
          id: "demo",
          name: "Demo",
          path: "/home/agent/workspace/demo",
          createdAt: 5,
        },
      ],
    })
  globalThis.fetch = (async (_input: RequestInfo | URL) => {
    if (first) {
      first = false
      return slow.promise
    }
    return result()
  }) as typeof fetch
  const render = async (pathname: string) =>
    act(async () =>
      root.render(
        <PaneNavContext.Provider
          value={{
            pathname,
            active: true,
            search: "?file=old.ts",
            backOr: () => {},
            pushSearch: (patch, opts) => {
              changes.push(opts?.pathname ?? patch)
              return true
            },
          }}
        >
          <Projects />
        </PaneNavContext.Provider>,
      ),
    )
  try {
    await render("/projects")
    await render("/chat")
    await new Promise((resolve) => setTimeout(resolve, 0))
    await render("/projects")
    await act(async () => slow.resolve(Response.json({ projects: [] })))
    const button = host.querySelector<HTMLButtonElement>(
      '[aria-label="Ouvrir Demo"]',
    )
    const manage = [...host.querySelectorAll("button")].find(
      (item) => item.textContent === "Gérer les projets d’équipe",
    )
    expect(manage).toBeTruthy()
    await act(async () => manage?.click())
    expect(button).toBeTruthy()
    await act(async () => button?.click())
    expect(changes).toEqual(["/config/team-projects", { id: "demo", file: null }])
  } finally {
    await act(async () => root.unmount())
    host.remove()
    globalThis.fetch = old
  }
})

test("choosing a second file in an open project waits for that exact file", async () => {
  const { checkArrival } = await import("../dashboard-arrival")
  const original = globalThis.fetch
  const host = document.body.appendChild(document.createElement("div"))
  const root = createRoot(host)
  host.id = "ob-main"
  host.dataset.dashboardPage = "projects"
  const path = "/home/agent/workspace/demo"
  const files:string[] = []
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url === "/api/projects") return Response.json({projects:[{id:"demo",name:"Demo",path}]})
    if (url === "/api/desktop") return Response.json({phase:"running"})
    if (url.startsWith("/api/projects/demo/files?")) return Response.json([])
    if (url.startsWith("/api/projects/demo/file?")) {
      files.push(new URL(url, "http://localhost").searchParams.get("path")!)
      return Response.json({type:"binary",content:""})
    }
    throw Error(url)
  }) as typeof fetch
  try {
    for (const name of ["one.png","two.png"]) {
      const file = path + "/" + name
      const search = "?id=demo&file=" + encodeURIComponent(file)
      await act(async () => root.render(<PaneNavContext.Provider value={{
        pathname:"/projects",active:true,search,backOr:()=>{},pushSearch:()=>true,
      }}><Projects /></PaneNavContext.Provider>))
      expect(await checkArrival("projects",1,location.pathname + location.search,
        {destination:"projects",id:"demo",child:file})).toBe("completed")
    }
    expect(files).toEqual([path+"/one.png",path+"/two.png"])
  } finally {
    act(()=>root.unmount())
    host.remove()
    globalThis.fetch = original
  }
})
