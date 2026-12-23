import type { DashboardDestination } from "../../../packages/plugin-kit/src/dashboard-actions"
import type { DashboardSelection } from "./dashboard-navigation"

// The router mounting a page does not imply its model is ready. Keep private
// identities in weak keys instead of DOM attributes or history receipts.
const mounted = new WeakMap<
  Element,
  { page: DashboardDestination; id: string; child?: string }
>()

export function SelectedDestination({
  page,
  id,
  child,
}: {
  page: DashboardDestination
  id?: string | null
  child?: string | null
}) {
  return (
    <span
      hidden
      data-dashboard-ready=""
      ref={(element) => {
        if (element)
          mounted.set(element, {
            page,
            id: id || "",
            child: child || undefined,
          })
      }}
    />
  )
}

export async function checkArrival(
  destination: DashboardDestination,
  pane: 1 | 2,
  expectedUrl: string,
  selection?: DashboardSelection,
): Promise<"accepted" | "completed"> {
  const end = Date.now() + 3500
  do {
    await new Promise((resolve) => setTimeout(resolve, 50))
    if (location.pathname + location.search !== expectedUrl || document.hidden)
      return "accepted"
    const root = document.getElementById(pane === 1 ? "ob-main" : "ob-main-2")
    if (
      !root ||
      root.dataset.dashboardPage !== destination ||
      root.closest("[hidden]")
    )
      continue
    if (root.querySelector('[aria-busy="true"],[role="alert"]')) continue
    if (
      !selection &&
      !["chat", "projects", "media", "automations"].includes(destination)
    )
      return "completed"
    for (const node of root.querySelectorAll("[data-dashboard-ready]")) {
      const active = mounted.get(node)
      if (
        active?.page !== destination ||
        node.parentElement?.closest("[hidden],[inert]")
      )
        continue
      if (
        !selection ||
        (active.id === selection.id &&
          (!selection.child || active.child === selection.child))
      )
        return "completed"
    }
  } while (Date.now() < end)
  // This is not a failure receipt. A slow load is never a reason to repeat
  // an already dispatched operation.
  return "accepted"
}
