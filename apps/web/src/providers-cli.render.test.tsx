import { GlobalRegistrator } from "@happy-dom/global-registrator"

if (!GlobalRegistrator.isRegistered)
  GlobalRegistrator.register({ url: "http://localhost/" })
;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true

import { describe, expect, test } from "bun:test"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { CliSubscriptions } from "./Providers"

type Item = Parameters<typeof CliSubscriptions>[0]["items"][number]

const many = Array.from({ length: 9 }, (_, index) => ({
  id: `gemini-${index}`,
  name: `Gemini ${index}`,
}))

function item(overrides: Partial<Item> = {}): Item {
  return {
    id: "claude-code",
    label: "Claude Code",
    description: "",
    installed: true,
    loggedIn: false,
    account: null,
    models: [{ id: "opus", name: "Claude Code · Opus" }],
    ...overrides,
  }
}

async function render(
  props: Partial<Parameters<typeof CliSubscriptions>[0]> = {},
) {
  const host = document.createElement("div")
  document.body.append(host)
  const root = createRoot(host)
  const logins: string[] = []
  const logouts: string[] = []
  await act(async () => {
    root.render(
      <CliSubscriptions
        items={[]}
        available
        teamLockedAuth={false}
        loginBusy={false}
        mobile={false}
        onLogin={(id) => logins.push(id)}
        onLogout={(id) => logouts.push(id)}
        {...props}
      />,
    )
  })
  const click = async (text: string) => {
    const button = [...host.querySelectorAll("button")].find((node) =>
      node.textContent?.includes(text),
    )
    if (!button) throw new Error(`no button "${text}"`)
    await act(async () => {
      button.click()
    })
  }
  return { host, click, logins, logouts }
}

describe("CLI subscriptions card", () => {
  test("one row per CLI: label, state, models, and the login action", async () => {
    const { host, click, logins } = await render({
      items: [
        item(),
        item({
          id: "antigravity",
          label: "Antigravity",
          loginHint: "Pick Google OAuth, then paste the code.",
          models: many,
        }),
      ],
    })
    const text = host.textContent ?? ""
    expect(text).toContain("Claude Code")
    expect(text).toContain("Claude Code · Opus")
    expect(text).toContain("Antigravity")
    // A CLI with dozens of models names the count and the first few.
    expect(text).toContain("9 models · Gemini 0 · Gemini 1 · Gemini 2 · …")
    expect(text).not.toContain("Gemini 8")
    // The hint tells how this CLI's sign-in completes.
    expect(text).toContain("Pick Google OAuth, then paste the code.")
    expect(
      [...host.querySelectorAll("button")].map((n) => n.textContent),
    ).toEqual(["Log in", "Log in"])
    await click("Log in")
    expect(logins).toEqual(["claude-code"])
  })

  test("a signed-in CLI shows its account, no hint, and logs out", async () => {
    const { host, click, logouts } = await render({
      items: [
        item({
          loggedIn: true,
          account: "a@b.test",
          loginHint: "Pick Google OAuth, then paste the code.",
        }),
      ],
    })
    const text = host.textContent ?? ""
    expect(text).toContain("Connected · a@b.test")
    expect(text).not.toContain("Pick Google OAuth")
    await click("Log out")
    expect(logouts).toEqual(["claude-code"])
  })

  test("a missing CLI cannot be logged into; an older card has no hint", async () => {
    const { host } = await render({
      items: [
        item({ installed: false }),
        item({ id: "muse-code", label: "Muse", loginHint: undefined }),
      ],
    })
    const text = host.textContent ?? ""
    expect(text).toContain("Not installed")
    expect(text).not.toContain("Pick Google OAuth")
    expect(text).toContain("Muse")
  })

  test("team mode replaces the actions with the team note", async () => {
    const { host } = await render({ items: [item()], teamLockedAuth: true })
    expect(host.querySelectorAll("button")).toHaveLength(0)
    expect(host.textContent).toContain("Géré par l’équipe")
  })
})
