import { isConfiguredToken, PAGE_TOKEN_HEADER } from "./auth"

export type PluginProject = { id: string; name: string }

export interface PluginProjects {
  list(): Promise<{ projects: PluginProject[] }>
  create(input: { name: string }): Promise<{ project: PluginProject }>
  edit(id: string, input: { name: string }): Promise<{ project: PluginProject }>
}

export function projectsClient(
  control: string | undefined,
  token: string,
  signal: AbortSignal,
  send: typeof fetch = fetch,
): PluginProjects {
  async function request<T>(
    method: string,
    input?: { name: string },
    id?: string,
  ): Promise<T> {
    if (!control || !isConfiguredToken(token))
      throw Error("Projects require an owner request on an installed plugin")
    const url = new URL("/api/plugins/projects", control)
    if (method === "PATCH") {
      if (!id || !/^[a-zA-Z0-9_-]+$/.test(id)) throw Error("Invalid project ID")
      url.pathname += `/${id}`
    }
    const res = await send(url, {
      method,
      signal,
      redirect: "error",
      headers: {
        [PAGE_TOKEN_HEADER]: token,
        ...(input ? { "content-type": "application/json" } : {}),
      },
      body: input ? JSON.stringify(input) : undefined,
    })
    if (!res.ok) throw Error(`Project request failed (${res.status})`)
    return res.json() as Promise<T>
  }
  return {
    list: () => request("GET"),
    create: (input) => request("POST", input),
    edit: (id, input) => request("PATCH", input, id),
  }
}
