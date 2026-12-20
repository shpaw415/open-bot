import { afterEach, beforeEach, expect, test } from "bun:test"
import { act } from "react"
import type { Root } from "react-dom/client"
import type { Me } from "./api"
import { NotificationSettings } from "./NotificationSettings"
import {
  emptyNotifyPolicy,
  loadNotifyPolicy,
  NOTIFY_CHANNEL_SPECS,
  type NotifyPolicy,
  resetNotifyPolicyStore,
} from "./notify-policy"
import { setupReactDom } from "./test-support/react-dom"

const reactDomPromise = setupReactDom()

const POLICY_PATH = "/api/notifications/policy"
const ME: Me = {
  id: "u-notify",
  email: "tester@localhost",
  role: "user",
  language: "fr",
} as Me

const realFetch = globalThis.fetch

let policy: NotifyPolicy
let puts: unknown[]
let failPuts: boolean
let sessionsAnswer: "ok" | "asleep"

function installFetch() {
  policy = emptyNotifyPolicy()
  puts = []
  failPuts = false
  sessionsAnswer = "ok"
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString()
    const path = url.split("?")[0]
    const method = (init?.method ?? "GET").toUpperCase()
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      })
    if (path === POLICY_PATH) {
      if (method === "GET") return json(policy)
      const body = init?.body
        ? (JSON.parse(String(init.body)) as Record<string, unknown>)
        : {}
      puts.push(body)
      if (failPuts)
        return json({ error: 'unknown notification type "pushes"' }, 400)
      policy = {
        types: { ...policy.types, ...(body.types as NotifyPolicy["types"]) },
        threads: {
          ...policy.threads,
          ...(body.threads as NotifyPolicy["threads"]),
        },
      }
      for (const section of ["types", "threads"] as const) {
        for (const [key, value] of Object.entries(body[section] ?? {})) {
          if (value === null) {
            const next: Record<string, unknown> = { ...policy[section] }
            delete next[key]
            policy = { ...policy, [section]: next }
          }
        }
      }
      if (body.reset === true) policy = emptyNotifyPolicy()
      return json(policy)
    }
    if (path === "/api/opencode/session") {
      return sessionsAnswer === "ok"
        ? json([{ id: "ses_1", title: "Veille hebdomadaire" }])
        : new Response("asleep", { status: 503 })
    }
    return json({})
  }) as typeof fetch
}

let root: Root | null = null
let container: HTMLDivElement | null = null

beforeEach(() => {
  resetNotifyPolicyStore()
  localStorage.clear()
  installFetch()
})

afterEach(async () => {
  if (root) {
    await act(async () => root?.unmount())
    root = null
  }
  container?.remove()
  container = null
  globalThis.fetch = realFetch
  resetNotifyPolicyStore()
})

/** Lets the mount refresh and the passive title read answer. */
async function settle(ms = 30) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms))
  })
}

async function mount(me: Me = ME) {
  const { createRoot } = await reactDomPromise
  // Signed on, as the shell does before any settings page can open.
  await loadNotifyPolicy(ME.id)
  container = document.createElement("div")
  document.body.appendChild(container)
  await act(async () => {
    root = createRoot(container!)
    root.render(<NotificationSettings me={me} />)
  })
  await settle()
  return container
}

function row(name: string) {
  const found = Array.from(
    container?.querySelectorAll("label.ob-notify-row") ?? [],
  ).find((label) => label.textContent?.includes(name))
  if (!found) throw new Error(`no row for ${name}`)
  return {
    label: found as HTMLLabelElement,
    input: found.querySelector('input[type="checkbox"]') as HTMLInputElement,
  }
}

async function toggle(name: string) {
  const { input } = row(name)
  await act(async () => {
    input.click()
  })
}

async function clickText(text: string) {
  const button = Array.from(
    document.querySelectorAll<HTMLButtonElement>("button"),
  ).find((candidate) => candidate.textContent?.trim() === text)
  if (!button) throw new Error(`no button "${text}"`)
  await act(async () => {
    button.click()
  })
}

test("every type is listed, on by default, and a switch writes its rule through", async () => {
  await mount()
  const inputs = Array.from(
    container!.querySelectorAll<HTMLInputElement>("label.ob-notify-row input"),
  )
  expect(inputs).toHaveLength(NOTIFY_CHANNEL_SPECS.length)
  expect(inputs.every((input) => input.checked)).toBe(true)
  expect(container!.textContent).toContain("Demande de l’agent")
  expect(container!.textContent).toContain("Réponse terminée")
  expect(
    Array.from(container!.querySelectorAll("button")).some((button) =>
      button.textContent?.includes("Rétablir les réglages par défaut"),
    ),
  ).toBe(false)

  // The user's example: agent requests stay, finished replies go quiet.
  await toggle("Réponse terminée")
  expect(row("Réponse terminée").input.checked).toBe(false)
  expect(row("Demande de l’agent").input.checked).toBe(true)
  expect(puts).toEqual([{ types: { reply: false } }])
  expect(policy).toEqual({ types: { reply: false }, threads: {} })

  // Back on clears the rule rather than storing an explicit "true".
  await toggle("Réponse terminée")
  expect(row("Réponse terminée").input.checked).toBe(true)
  expect(puts[1]).toEqual({ types: { reply: null } })
  expect(policy).toEqual({ types: {}, threads: {} })
})

test("a refused edit is reported and the switch returns to what the server holds", async () => {
  await mount()
  failPuts = true
  await toggle("Extensions")
  expect(container!.textContent).toContain(
    "Impossible d’enregistrer le réglage",
  )
  expect(container!.textContent).toContain("unknown notification type")
  expect(row("Extensions").input.checked).toBe(true)
  expect(policy).toEqual({ types: {}, threads: {} })
})

test("restore the defaults asks for a confirmation, then resets every rule", async () => {
  await mount()
  await toggle("Résultat d’automatisation")
  expect(policy.types).toEqual({ cron: false })
  await clickText("Rétablir les réglages par défaut")
  expect(puts).toHaveLength(1)
  await clickText("Tout réautoriser ?")
  expect(puts[1]).toEqual({ reset: true })
  expect(row("Résultat d’automatisation").input.checked).toBe(true)
})

test("a conversation's rule is listed with its title, changes in place, and returns to the type", async () => {
  policy = { types: {}, threads: { ses_1: "mute", ses_2: "allow" } }
  await mount()
  const group = container!.querySelector("fieldset.ob-notify-segment")
  // A fieldset named by its legend: a group of buttons with a name.
  expect(group?.tagName).toBe("FIELDSET")
  expect(group!.querySelector("legend")?.textContent).toBe(
    "Règle de notification pour Veille hebdomadaire",
  )
  expect(
    group!.querySelector('[aria-pressed="true"]')?.textContent?.trim(),
  ).toBe("Jamais")
  await act(async () => {
    Array.from(group!.querySelectorAll("button"))
      .find((button) => button.textContent?.trim() === "Toujours")
      ?.click()
  })
  expect(puts).toEqual([{ threads: { ses_1: "allow" } }])
  expect(
    group!.querySelector('[aria-pressed="true"]')?.textContent?.trim(),
  ).toBe("Toujours")
  // A second rule: an untitled conversation shows its id's tail.
  expect(container!.textContent).toContain("Sans titre · ses_2")
  // "Comme le type" removes the rule, and the row with it.
  await act(async () => {
    Array.from(group!.querySelectorAll("button"))
      .find((button) => button.textContent?.trim() === "Comme le type")
      ?.click()
  })
  expect(puts[1]).toEqual({ threads: { ses_1: null } })
  expect(policy.threads).toEqual({ ses_2: "allow" })
  // …and only the other conversation's rule is listed.
  const left = container!.querySelectorAll("fieldset.ob-notify-segment")
  expect(left.length).toBe(1)
  expect(left[0]?.querySelector("legend")?.textContent).toBe(
    "Règle de notification pour Sans titre · ses_2",
  )
})

test("a sleeping desktop is not woken for titles: the rules still list, by id", async () => {
  policy = { types: {}, threads: { ses_1: "mute" } }
  sessionsAnswer = "asleep"
  await mount()
  expect(container!.textContent).toContain("Sans titre · ses_1")
  expect(container!.textContent).toContain("Environnement en veille")
})

test("English accounts read English", async () => {
  await mount({ ...ME, language: "en" })
  expect(container!.textContent).toContain("Agent request")
  expect(container!.textContent).toContain("Reply finished")
  expect(container!.textContent).toContain("By conversation")
})
