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

  test("meters split Unicode, long lines and escaped usage keys without altering the stream", async () => {
    const event = `{"response":{"output":"${"🎲".repeat(64 * 1024)}","\\u0075sage":{"input_tokens":9,"output_tokens":3}}}`
    const expected = { promptTokens: 9, completionTokens: 3, totalTokens: 12 }
    const text = `  \r\ndata: {"delta":"é"}\n\ndata: ${event}\r\ndata: [DONE]`
    expect(await fragmentedUsage(text)).toEqual(expected)
    expect(await fragmentedUsage(" \n".repeat(20) + event)).toEqual(expected)
  })

  test("ignores long comments, resumes at the next line and preserves null vs omitted counters", async () => {
    const start = {
      type: "message_start",
      message: {
        usage: {
          prompt_tokens: 42,
          input_tokens: 7,
          cache_read_input_tokens: 3,
          details: "x".repeat(65_536),
        },
      },
    }
    const text = [
      "event: message_start",
      `${" ".repeat(13)}data: ${JSON.stringify(start)}`,
      `:${"x".repeat(65_536)}data: {"usage":{"input_tokens":1000}}`,
      'data: {"type":"message_delta","usage":{"prompt_tokens":null,"output_tokens":2}}',
      'data: {"type":"message_delta","usage":{"output_tokens":4}}',
      "event: message_stop",
    ].join("\r\n")
    const expected = { promptTokens: 10, completionTokens: 4, totalTokens: 14 }
    expect(parseSseUsage(text)).toEqual(expected)
    expect(await fragmentedUsage(text)).toEqual(expected)
  })

  test("cancellation preserves previous counters, cancels the source and releases the lock", async () => {
    const encoded = new TextEncoder().encode(
      'data: {"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}\n\ndata: {"usage":',
    )
    let reason: unknown
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoded)
      },
      cancel(value) {
        reason = value
      },
    })
    const teed = teeUsage(source)
    const reader = teed.stream.getReader()
    expect((await reader.read()).value).toEqual(encoded)
    await reader.cancel("stopped")
    expect(reason).toBe("stopped")
    expect(source.locked).toBe(false)
    expect(await teed.usage).toEqual({
      promptTokens: 1,
      completionTokens: 1,
      totalTokens: 2,
    })
  })

  test("source errors propagate while settling the usage result", async () => {
    const source = new ReadableStream<Uint8Array>({
      pull() {
        throw Error("source failure")
      },
    })
    const { stream, usage } = teeUsage(source)
    await expect(stream.getReader().read()).rejects.toThrow("source failure")
    expect(await usage).toBeNull()
    expect(source.locked).toBe(false)
  })

  test("a stalled upstream cancellation releases the reader while teardown is pending", async () => {
    const teardown = Promise.withResolvers<void>()
    const source = new ReadableStream<Uint8Array>({
      cancel() { return teardown.promise },
    })
    const { stream, usage } = teeUsage(source)
    const reader = stream.getReader()
    const pending = reader.read()
    const cancelled = reader.cancel()
    expect((await pending).done).toBe(true)
    expect(await usage).toBeNull()
    expect(source.locked).toBe(false)
    teardown.resolve()
    await cancelled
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
