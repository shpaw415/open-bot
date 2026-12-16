import { createContext, useContext } from "react"
export const PluginInbox = createContext<
  { id: string; plugin: string; label: string; fr: boolean; open: () => void }[]
>([])
export const usePluginInbox = () => useContext(PluginInbox)
