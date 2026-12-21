// Browser entry shared by the panel layout and isolated end-to-end checks.
import { createRoot } from "react-dom/client"
import { ThemeModeProvider } from "./theme"
import { WorkerPanel } from "./WorkerPanel"
import "./app.css"

const root = document.getElementById("root")
if (!root) throw Error("Missing Worker panel mount")
createRoot(root).render(
  <ThemeModeProvider>
    <WorkerPanel plugins />
  </ThemeModeProvider>,
)
