import Editor, {
  type EditorProps,
  loader,
  useMonaco,
} from "@monaco-editor/react"
import { createElement, useLayoutEffect } from "react"
import { syntaxColors } from "./tool-colors"
import { useToolPalette } from "./use-tool-palette"

loader.config({ paths: { vs: "/monaco/vs" } })

// Monaco shares its theme registry between editors. Redefine one stable name
// so palette switches preserve models, draft text, focus and undo history.
export default function MonacoEditor(props: EditorProps) {
  const tokens = useToolPalette("editor")
  const monaco = useMonaco()
  useLayoutEffect(() => {
    if (tokens) monaco?.editor.defineTheme("open-bot", syntaxColors(tokens))
  }, [monaco, tokens])
  return createElement(Editor, {
    ...props,
    theme: tokens && monaco ? "open-bot" : props.theme,
  })
}
