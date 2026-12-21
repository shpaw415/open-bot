import { createLibrary, defineComponent, Renderer } from "@openuidev/react-lang"
import { createRoot } from "react-dom/client"
import { flushSync } from "react-dom"
import { z } from "zod/v4"
import type { ChatRendererApi } from "../../packages/plugin-kit/src/sdk"

const checklist = defineComponent({
  name: "Checklist",
  description: "A local checklist with a heading and up to 40 tasks.",
  props: z.object({ title: z.string(), items: z.array(z.string()).max(40) }),
  component: ({ props }) => (
    <>
      <h3>{props.title}</h3>
      {props.items?.map((item, index) => (
        <label key={JSON.stringify([index, item])}>
          <input type="checkbox" />
          {item}
        </label>
      ))}
    </>
  ),
})
const library = createLibrary({ components: [checklist], root: "Checklist" })
let root: ReturnType<typeof createRoot> | undefined
const renderer: ChatRendererApi = window.openbotRenderer!
renderer.onRender(({ source, streaming }) => {
  const main = document.querySelector("main")!
  root ??= createRoot(main)
  flushSync(() => {
    root!.render(
      <Renderer library={library} response={source} isStreaming={streaming} />,
    )
  })
  if (!main.querySelector("h3")) throw Error("Expected a Checklist")
})
