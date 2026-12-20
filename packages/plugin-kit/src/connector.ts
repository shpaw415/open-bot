/** Self-contained authoring contract. Type-only imports disappear in the offline runner. */
export type ConnectorChat = {
  model: string
  messages: { role: string; content: unknown }[]
  stream: boolean
  [key: string]: unknown
}
export type ConnectorResult = {
  text: string
  finish?: "stop" | "length"
  usage?: { input: number; output: number }
}
export interface ConnectorV1 {
  apiVersion: 1
  chat: {
    request(input: ConnectorChat): Record<string, unknown>
    response(value: unknown, input: ConnectorChat): ConnectorResult
    /** Yield text as it arrives. Throw if the upstream terminates early. */
    stream?(
      lines: AsyncIterable<string>,
      input: ConnectorChat,
    ): AsyncIterable<ConnectorResult>
  }
}
