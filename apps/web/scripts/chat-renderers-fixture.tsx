// Browser fixture for scripts/verify-chat-renderers.cjs
import { createRoot } from "react-dom/client"
import { resolveTheme } from "../../../packages/plugin-kit/src/theme"
import { ChatMarkdown } from "../src/chat-markdown"
import { ChatRenderers } from "../src/chat-renderers"
import { FrameTheme } from "../src/plugin-theme"
import { PluginsProvider } from "../src/plugin-ui"
import "../src/app.css"

const root = createRoot(document.body)
Object.assign(window, {
  show(
    text: string,
    assistantStreaming?: boolean,
    thread = "chat",
    mode: "dark" | "light" = "light",
    fr = false,
    messageId = "answer",
    identity = "user",
  ) {
    document.documentElement.dataset.theme = mode
    root.render(
      <FrameTheme.Provider value={{ mode, tokens: resolveTheme(mode).tokens }}>
        <PluginsProvider active identity={identity}>
          <ChatRenderers thread={thread} fr={fr}>
            <div className="ob-msg ob-msg-assistant">
              <div className="ob-bubble ob-bubble-assistant">
                <div className="ob-md">
                  <ChatMarkdown
                    text={text}
                    messageId={messageId}
                    assistantStreaming={assistantStreaming}
                  />
                </div>
              </div>
            </div>
          </ChatRenderers>
        </PluginsProvider>
      </FrameTheme.Provider>,
    )
  },
})
