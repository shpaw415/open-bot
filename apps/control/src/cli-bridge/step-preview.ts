// Activity is persisted and can be read back after a restart. Project a
// short prefix from structured tool input only. Never use a provider's
// free-form title, command output, patch content or MCP arguments.
const limit = 120
const sensitive =
  /(?:pass|secret|token|credential|auth|bearer|cookie|header|session[-_]?id|access[-_]?key|api[-_]?key|private[-_]?key|\.env\b|\.netrc|\.npmrc|\.ssh\b|(?:sk|rk|pk)-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA|[a-z0-9]{32})/i

// Only simple local paths and ordinary command words. Stop at the first
// unsupported argument, including assignments, URLs and shell expansions.
function plain(word: string) {
  return /^[a-zA-Z0-9_./~+*-]+$/.test(word) && !sensitive.test(word)
}

function filePreview(path: string) {
  const prefix = path.endsWith(" …") ? path.slice(0, -2) : path
  if (plain(prefix) && (prefix.includes("/") || prefix.includes(".")))
    return path
}

const commands = new Set(
  "cd pwd ls tree stat file du df find head tail cat wc sort uniq cut grep rg git diff mkdir touch cp mv rm chmod readlink realpath which command date uname ps env export echo printf sed awk jq curl wget ssh scp docker kubectl make cargo go python python3 pip node bun bunx npm npx pnpm yarn deno tsc bash sh zsh".split(
    " ",
  ),
)
const hideArguments = new Set(
  "env export echo printf curl wget ssh scp sed awk jq bash sh zsh".split(" "),
)

function commandPreview(value: string) {
  // Codex app-server wraps exec_command in the desktop's login shell.
  let command = value.trim()
  const shell = /^(?:\/(?:usr\/)?bin\/)?(?:ba|z)?sh\s+-(?:l?c|cl)\s+/.exec(
    command,
  )
  if (shell) {
    command = command.slice(shell[0].length).trimStart()
    const quote = command[0]
    if ((quote === "'" || quote === '"') && command.endsWith(quote))
      command = command.slice(1, -1)
  }
  const [firstLine] = command.split(/[\r\n]/, 1)
  let text = ""
  let program = ""
  const clipped = () => (text ? `${text} …` : undefined)
  for (const word of (firstLine ?? "").split(/[ \t]+/)) {
    const token = word.replace(/^(['"])([a-zA-Z0-9_./~+*-]+)\1$/, "$2")
    if (!token) continue
    if (text.length + token.length + 1 > limit - 2) return clipped()
    if (program && ["&&", "||", "|", ";"].includes(token)) {
      program = ""
    } else if (!program) {
      const name = token.replace(/^\/(?:usr\/)?bin\//, "")
      if (!commands.has(name) && !/^ob-[a-z][a-z-]{0,30}$/.test(name))
        return clipped()
      program = name
    } else if (
      hideArguments.has(program) ||
      program.startsWith("ob-") ||
      !plain(token) ||
      /^(?:config|login|--key|--data|-m|-c|-e|-H|-u)$/.test(token) ||
      (/^-(?:c|e|p|H|u).+/.test(token) &&
        !["ls", "rg", "grep"].includes(program)) ||
      (program === "docker" && token.startsWith("-p"))
    )
      return clipped()
    text = text ? `${text} ${token}` : token
  }
  return command === firstLine ? text || undefined : clipped()
}

export function stepPreview(tool: string, value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 16_384) return
  if (tool === "bash") return commandPreview(value)
  if (tool === "read" || tool === "edit" || tool === "search") {
    const path = filePreview(value)
    if (path)
      return path.length > limit ? `${path.slice(0, limit - 2)} …` : path
  }
  return
}
