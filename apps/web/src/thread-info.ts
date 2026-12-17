/**
 * What the open Workspaces know about the user's conversations — title,
 * persona, whether a turn runs — for whoever is not a Workspace: a plugin
 * page opened beside a chat (a split pane) is told about the conversation
 * it was opened for, and keeps being told while the pane follows the open
 * thread. Only presentation facts live here; the thread's id rides the
 * URL (plugin-panel.ts), so a reload or Back restores the same pair.
 *
 * The newest list wins: every Workspace publishes the same account's
 * sessions, so two panes holding a Workspace agree.
 */

export type ThreadFolderInfo = {
  id: string
  name: string
}

export type ThreadProjectInfo = {
  id: string
  slug: string
  name: string
  /** True when inherited from the thread's folder rather than bound directly. */
  inherited: boolean
}

export type ThreadInfo = {
  id: string
  title: string
  /** Persona display name, or null for the plain assistant. */
  persona: string | null
  /** A turn is running on the thread. */
  busy: boolean
  /** Folder this thread is filed in, or null when unfiled. */
  folder?: ThreadFolderInfo | null
  /** Active team project for this thread (direct or folder-inherited), or null. */
  project?: ThreadProjectInfo | null
}

const infos = new Map<string, ThreadInfo>()
const listeners = new Set<() => void>()

function sameFolder(
  a: ThreadFolderInfo | null | undefined,
  b: ThreadFolderInfo | null | undefined,
): boolean {
  if (!a && !b) return true
  if (!a || !b) return false
  return a.id === b.id && a.name === b.name
}

function sameProject(
  a: ThreadProjectInfo | null | undefined,
  b: ThreadProjectInfo | null | undefined,
): boolean {
  if (!a && !b) return true
  if (!a || !b) return false
  return (
    a.id === b.id &&
    a.slug === b.slug &&
    a.name === b.name &&
    a.inherited === b.inherited
  )
}

/** Replace what is known (each Workspace publishes its whole list). */
export function publishThreadInfos(next: Iterable<ThreadInfo>): void {
  const replaced = new Map<string, ThreadInfo>()
  for (const info of next) replaced.set(info.id, info)
  let changed = replaced.size !== infos.size
  for (const [id, info] of replaced) {
    const prior = infos.get(id)
    if (
      !prior ||
      prior.title !== info.title ||
      prior.persona !== info.persona ||
      prior.busy !== info.busy ||
      !sameFolder(prior.folder, info.folder) ||
      !sameProject(prior.project, info.project)
    ) {
      changed = true
    }
  }
  if (!changed) return
  infos.clear()
  for (const [id, info] of replaced) infos.set(id, info)
  for (const listener of listeners) listener()
}

export function threadInfo(id: string): ThreadInfo | undefined {
  return infos.get(id)
}

export function subscribeThreadInfo(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function clearThreadInfos(): void {
  infos.clear()
  for (const listener of listeners) listener()
}
