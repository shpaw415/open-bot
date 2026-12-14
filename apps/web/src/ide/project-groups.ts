import type { ProjectInfo } from "./types"

const PLUGINS_ROOT = "/home/agent/plugins-create"
const SHARED_ROOT = "/home/agent/workspace/shared"

function isSharedProject(project: ProjectInfo): boolean {
  if (project.shared || project.category === "shared") return true
  return (
    project.path === SHARED_ROOT || project.path.startsWith(`${SHARED_ROOT}/`)
  )
}

// The control plane tags projects pointing into ~/plugins-create as the
// "plugins" sub-category; fall back to the path prefix for rows saved by
// older control planes that do not send the field yet.
function isPluginProject(project: ProjectInfo): boolean {
  if (project.category) return project.category === "plugins"
  return (
    project.path === PLUGINS_ROOT || project.path.startsWith(`${PLUGINS_ROOT}/`)
  )
}

export function groupProjects(projects: ProjectInfo[]): {
  shared: ProjectInfo[]
  plugins: ProjectInfo[]
  general: ProjectInfo[]
} {
  const shared: ProjectInfo[] = []
  const plugins: ProjectInfo[] = []
  const general: ProjectInfo[] = []
  for (const project of projects) {
    if (isSharedProject(project)) shared.push(project)
    else if (isPluginProject(project)) plugins.push(project)
    else general.push(project)
  }
  return { shared, plugins, general }
}
