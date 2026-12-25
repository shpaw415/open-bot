import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useMemo,
} from "react"
import {
  activateConversations,
  ConversationStore,
  deactivateConversations,
} from "./conversation-store"
import { ThreadDeletionProvider } from "./thread-deletions"

const Context = createContext<ConversationStore | null>(null)

export function ConversationsProvider({
  identity,
  children,
}: {
  identity: string
  children: ReactNode
}) {
  const store = useMemo(() => new ConversationStore(identity), [identity])
  useEffect(() => {
    activateConversations(store)
    return () => {
      deactivateConversations(store)
      store.dispose()
    }
  }, [store])
  return (
    <Context.Provider value={store}>
      <ThreadDeletionProvider key={identity} store={store}>
        {children}
      </ThreadDeletionProvider>
    </Context.Provider>
  )
}

export function useConversations() {
  const store = useContext(Context)
  if (!store) throw new Error("conversation provider missing")
  return store
}
