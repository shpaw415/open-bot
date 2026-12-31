# Personal projects (plugin API 1.11.0)

Use this guide when an installed plugin needs to work with the owner's personal projects. To open the Projects page, use [dashboard navigation](dashboard-actions.md) with `open.projects` alone.

## Plan the actions

In `DIRECTIVE.md`, map each user action to its owner route and the smallest set of grants. Each scope works independently.

| User action | Scope | Server call | Result |
| --- | --- | --- | --- |
| Pick an existing project | `read` | `ctx.projects.list()` | `{ projects }` |
| Create a project | `create` | `ctx.projects.create({ name })` | `{ project }` |
| Rename a project | `edit` | `ctx.projects.edit(id, { name })` | `{ project }` |

Each project contains only `id` and `name`. Keep the returned ID to rename a project later without requesting `read`. Renaming preserves its ID, folder and thread links. These grants exclude shared projects, custom paths, file access and deletion.

## Declare the grants

Start with a [page server](server.md) declared in `dashboard.pages.entry`. Merge these fields into the scaffold and keep any higher API minimum. This example supports all three actions. Remove unused scopes and routes together. Adding a scope requires install or update review.

```json
{
  "compatibility": { "minApiVersion": "1.11.0" },
  "permissions": { "projects": ["read", "create", "edit"] }
}
```

## Handle owner requests

Merge `projectRoutes` into the server's `routes`. Function handlers default to `auth: "owner"`. Use `ctx.projects` on the server only. Keep tokens out of the browser and never expose these operations through public routes. Trigger writes only when the user submits the corresponding action.

```ts
import { HttpError, type PluginRequestContext, type RouteHandler } from "@open-bot/plugin-server"

async function projectName(ctx: PluginRequestContext) {
  const input = await ctx.json<{ name?: unknown } | null>(4096)
  if (typeof input?.name !== "string" || !input.name.trim())
    throw new HttpError(400, "Enter a project name")
  return input.name.trim()
}

export const projectRoutes: Record<string, RouteHandler> = {
  "GET /api/projects": async ctx =>
    Response.json(await ctx.projects.list()),
  "POST /api/projects": async ctx => {
    const name = await projectName(ctx)
    return Response.json(await ctx.projects.create({ name }))
  },
  "PATCH /api/projects/:id": async ctx => {
    const id = ctx.params.id
    if (!id) throw new HttpError(400, "Choose a project")
    const name = await projectName(ctx)
    return Response.json(await ctx.projects.edit(id, { name }))
  },
}
```

Call these plugin routes with frame-relative URLs such as `api/projects`. Creation requires a running desktop and a fresh folder under `/home/agent/workspace`. The folder name `shared` is reserved. An existing name or folder causes a conflict (409). The SDK throws a plain `Error` for a failed control request. Handle failures in the route for user-facing feedback and avoid automatic retries. If access is revoked during creation, an unregistered empty folder can remain.

## Verify the plan

Mock project calls in hermetic tests. Check that missing grants, revoked access and duplicate names never show success. Verify that opening or reloading the UI cannot create or rename a project. After review, use a disposable installed test account to exercise the granted actions and confirm that renaming preserves the ID. Keep real project writes out of `selfTest` and previews.
