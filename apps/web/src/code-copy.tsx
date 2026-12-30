import { useDashboardText } from "./dashboard-language"
import { type ReactNode, useEffect, useRef, useState } from "react"
import { useAppearance } from "./appearance-context"
import { CheckIcon, ContentCopyIcon } from "./icons"

type HastNode = {
  type?: string
  value?: string
  properties?: { className?: string[] }
  children?: HastNode[]
}

export type MarkdownPreProps = {
  node?: unknown
  children?: ReactNode
}

export function nodeText(node: unknown): string {
  if (typeof node !== "object" || node === null) return ""
  const { type, value, children } = node as HastNode
  if (type === "text") return typeof value === "string" ? value : ""
  if (!Array.isArray(children)) return ""
  return children.map(nodeText).join("")
}

export function CodeCopyButton({ text }: { text: string }) {
  const { CODE_COPY } = useDashboardText()
  const [copied, setCopied] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current)
    },
    [],
  )
  function copy() {
    navigator.clipboard
      ?.writeText(text)
      .then(() => {
        setCopied(true)
        if (timer.current !== null) clearTimeout(timer.current)
        timer.current = setTimeout(() => setCopied(false), 2000)
      })
      .catch(() => {})
  }
  return (
    <button
      type="button"
      className={copied ? "ob-code-copy ob-code-copy-done" : "ob-code-copy"}
      title={CODE_COPY.copy}
      aria-label={copied ? CODE_COPY.copied : CODE_COPY.copy}
      onClick={copy}
    >
      {copied ? (
        <>
          <CheckIcon width={14} height={14} />
          {CODE_COPY.copied}
        </>
      ) : (
        <ContentCopyIcon width={14} height={14} />
      )}
    </button>
  )
}

export function MarkdownCodeBlock({ node, children }: MarkdownPreProps) {
  const source = nodeText(node)
  const text = source.replace(/\n$/, "")
  const { chat } = useAppearance()
  const language = (node as HastNode | undefined)?.children?.[0]?.properties
    ?.className
  const tint =
    chat?.code === "tinted" &&
    source.length <= 65536 &&
    language?.some((c) => c === "language-diff" || c === "language-patch")
  return (
    <div className="ob-code-wrap">
      <CodeCopyButton text={text} />
      <pre>
        {tint ? (
          <code className={language?.join(" ")}>
            {source.split(/(?<=\n)/).map((line, index) => {
              const tone = line.startsWith("+")
                ? "ob-diff-add"
                : line.startsWith("-")
                  ? "ob-diff-remove"
                  : ""
              return tone ? (
                // biome-ignore lint/suspicious/noArrayIndexKey: immutable line positions in a code block
                <span key={index} className={tone}>
                  {line}
                </span>
              ) : (
                line
              )
            })}
          </code>
        ) : (
          children
        )}
      </pre>
    </div>
  )
}
