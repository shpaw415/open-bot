import { describe, expect, test } from "bun:test"
import { accountActionError } from "./admin"
import { parseSseUsage, readUsage, teeUsage } from "./usage"

describe("usage parser", () => {
  async function fragmentedUsage(text: string) {
    const bytes = new TextEncoder().encode(text)
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < bytes.length; i += 7) {
          controller.enqueue(bytes.subarray(i, i + 7))
        }
        controller.close()
      },
    })
    const { stream, usage } = teeUsage(source)
    expect(await new Response(stream).text()).toBe(text)
    return usage
  }

  test("Responses JSON and completed SSE include cached input only once", async () => {
    const response = {
      usage: {
        input_tokens: 20,
        input_tokens_details: { cached_tokens: 12 },
        output_tokens: 3,
        total_tokens: 23,
      },
    }
    const event = { type: "response.completed", response }
    const text = `event: response.completed\r\ndata: ${JSON.stringify(event)}`
    const expected = { promptTokens: 20, completionTokens: 3, totalTokens: 23 }
    expect(readUsage(response)).toEqual(expected)
    expect(readUsage(event)).toEqual(expected)
    expect(await fragmentedUsage(JSON.stringify(response, null, 2))).toEqual(expected)
    expect(parseSseUsage(text)).toEqual(expected)
    expect(await fragmentedUsage(text)).toEqual(expected)
  })

  test("Messages retains input and cache counts across cumulative output deltas", async () => {
    const usage = {
      input_tokens: 2,
      cache_read_input_tokens: 10,
      cache_creation_input_tokens: 5,
      output_tokens: 7,
    }
    const message = { type: "message", usage }
    const start = { message: { usage: { ...usage, output_tokens: 1 } }, type: "message_start" }
    const text = [
      `data: ${JSON.stringify(start)}`,
      'data: {"type":"message_delta","usage":{"output_tokens":4}}',
      'data: {"type":"message_delta","usage":{"output_tokens":7}}',
      'data: {"type":"message_stop"}',
    ].join("\n\n")
    const expected = { promptTokens: 17, completionTokens: 7, totalTokens: 24 }
    expect(readUsage(message)).toEqual(expected)
    expect(readUsage(start)?.promptTokens).toBe(17)
    expect(await fragmentedUsage(JSON.stringify(message))).toEqual(expected)
    expect(parseSseUsage(text)).toEqual(expected)
    expect(await fragmentedUsage(text)).toEqual(expected)
  })

  test("reads the last SSE usage chunk", () => {
    const text = [
      'data: {"choices":[{"delta":{"content":"hi"}}]}',
      "",
      'data: {"choices":[],"usage":{"prompt_tokens":8,"completion_tokens":2,"total_tokens":10}}',
      "data: [DONE]",
    ].join("\n")
    expect(parseSseUsage(text)).toEqual({
      promptTokens: 8,
      completionTokens: 2,
      totalTokens: 10,
    })
    expect(readUsage({ usage: { prompt_tokens: 4 } })).toEqual({
      promptTokens: 4,
      completionTokens: 0,
      totalTokens: 4,
    })
    expect(readUsage({ id: "x" })).toBeNull()
  })

  test("tees a stream and still resolves usage if cancelled", async () => {
    const encoded = new TextEncoder().encode(
      'data: {"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}\n\n',
    )
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoded)
        controller.close()
      },
    })
    const teed = teeUsage(source)
    const text = await new Response(teed.stream).text()
    expect(text).toContain("prompt_tokens")
    expect(await teed.usage).toEqual({
      promptTokens: 1,
      completionTokens: 1,
      totalTokens: 2,
    })
  })
})

describe("account actions", () => {
  test("protects the last admin and self-delete", () => {
    const admin = { id: "a", role: "admin" as const, disabled: false }
    expect(accountActionError("a", admin, "delete", 1)).toBe(
      "cannot delete yourself",
    )
    expect(accountActionError("a", admin, "disable", 2)).toBe(
      "cannot disable yourself",
    )
    expect(accountActionError("a", admin, "demote", 1)).toBe(
      "cannot remove the last admin",
    )
    expect(
      accountActionError(
        "a",
        { id: "b", role: "user", disabled: false },
        "delete",
        1,
      ),
    ).toBeNull()
  })
})
