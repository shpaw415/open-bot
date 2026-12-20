import { expect, test } from "bun:test"
import { translate } from "./connector-protocol"

test("translation joins text blocks and rejects truncated answers", async () => {
  const content = [
    { type: "text", text: "one" },
    { type: "text", text: " two" },
  ]
  const reply = await translate(
    Response.json({ content }),
    "messages",
    false,
    false,
    "test",
  )
  expect((await reply.json()).choices[0].message.content).toBe("one two")
  await expect(
    translate(
      Response.json({ content, stop_reason: "max_tokens" }),
      "messages",
      false,
      false,
      "test",
    ),
  ).rejects.toThrow()
})

test("SSE translation requires the native terminal event before completing", async () => {
  const delta =
    'data: {"type":"response.output_text.delta","delta":"hello"}\n\n'
  for (const end of [
    "",
    "data: [DONE]\n\n",
    'data: {"type":"response.incomplete"}\n\n',
  ]) {
    const response = await translate(
      new Response(delta + end),
      "responses",
      false,
      true,
      "test",
    )
    await expect(response.text()).rejects.toThrow()
  }
  const body = delta + 'data: {"type":"response.completed"}\n\n'
  const completed = await translate(
    new Response(body),
    "responses",
    false,
    true,
    "test",
  )
  expect(await completed.text()).toContain("data: [DONE]")
})
