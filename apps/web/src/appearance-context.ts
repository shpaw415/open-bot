import { createContext, useContext } from "react"
import type { AppearanceStyles } from "../../../packages/plugin-kit/src/appearance"

export type ActiveAppearance = AppearanceStyles & { audioEnabled: boolean }
export const AppearanceContext = createContext<ActiveAppearance>({
  audioEnabled: false,
})
export function useAppearance() {
  return useContext(AppearanceContext)
}
