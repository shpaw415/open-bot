import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { afterAll } from "bun:test"

export async function setupReactDom() {
  const ownsDom = !GlobalRegistrator.isRegistered
  if (ownsDom) GlobalRegistrator.register({ url: "http://localhost/" })
  const globals = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
  const previous = globals.IS_REACT_ACT_ENVIRONMENT
  globals.IS_REACT_ACT_ENVIRONMENT = true
  afterAll(async () => {
    if (previous === undefined) delete globals.IS_REACT_ACT_ENVIRONMENT
    else globals.IS_REACT_ACT_ENVIRONMENT = previous
    if (ownsDom) await GlobalRegistrator.unregister()
  })
  // React caches input event support when the client first loads.
  return import("react-dom/client")
}
