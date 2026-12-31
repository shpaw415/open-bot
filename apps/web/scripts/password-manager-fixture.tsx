import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
import {
  PasswordRequest,
  PasswordSettings,
} from "../src/password-manager/PasswordManager"
import "../src/app.css"
import "@shpaw415/mui-lite/style.css"
const fr = location.search === "?fr"
const props = { owner: "fixture", fr }
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <PasswordSettings {...props} />
    <PasswordRequest
      {...props}
      sessionId="ses_example"
      title="Plan a trip"
      reconnects={0}
      subscribe={() => () => {}}
    />
  </StrictMode>,
)
