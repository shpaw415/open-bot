import { describe, expect, test } from "bun:test"
import {
  followPluginPanels,
  parsePluginLaunch,
  pluginFrameContext,
  pluginFrameQuery,
  pluginPanelUrl,
  pluginPathShape,
} from "./plugin-panel"

const PANEL = "/notes-pro:board?obaction=open-board&obthread=ses_a"
const pair = (primary: string, secondary: string | null) =>
  secondary === null
    ? primary
    : `${primary}${primary.includes("?") ? "&" : "?"}split=${encodeURIComponent(secondary)}`
const boundOf = (url: string) => {
  const split = new URL(url, "http://x").searchParams.get("split") ?? ""
  return new URLSearchParams(split.split("?")[1] ?? "").get("obthread")
}

describe("plugin panel launch (the pane's URL)", () => {
  test("a plain app tab names no launch", () => {
    expect(parsePluginLaunch("")).toBeNull()
    expect(parsePluginLaunch("?lang=fr")).toBeNull()
    expect(pluginPanelUrl("notes-pro:board", {})).toBe("/notes-pro:board")
  })

  test("reads the path, the action and the conversation it follows", () => {
    expect(
      parsePluginLaunch("?obpath=%2Fboard&obaction=open-board&obthread=ses_a"),
    ).toEqual({
      path: "/board",
      actionId: "open-board",
      threadId: "ses_a",
    })
    // Present and empty: bound, with no conversation open.
    expect(parsePluginLaunch("?obthread=")).toEqual({
      path: null,
      actionId: null,
      threadId: "",
    })
    expect(parsePluginLaunch("?obpath=%2Fnotes%2F1")).toEqual({
      path: "/notes/1",
      actionId: null,
      threadId: null,
    })
    // Not shapes the dashboard will act on: dropped, never passed on.
    expect(
      parsePluginLaunch(
        "?obpath=%2F..%2Fx&obaction=Bad%20Id&obthread=two%20words",
      ),
    ).toEqual({
      path: null,
      actionId: null,
      threadId: "",
    })
    expect(pluginPathShape("//evil.example/x")).toBeNull()
    expect(pluginPathShape("/a\\b")).toBeNull()
    expect(pluginPathShape(`/${"x".repeat(201)}`)).toBeNull()
  })

  test("writes the launch a pane URL carries", () => {
    expect(
      pluginPanelUrl("notes-pro:board", {
        path: "/board",
        threadId: "ses_a",
        actionId: "open-board",
      }),
    ).toBe(
      "/notes-pro:board?obpath=%2Fboard&obthread=ses_a&obaction=open-board",
    )
    // An action without thread context binds nothing: no obthread at all.
    expect(pluginPanelUrl("notes-pro:board", { actionId: "tools" })).toBe(
      "/notes-pro:board?obaction=tools",
    )
    // Bound with no conversation open: present and empty.
    expect(pluginPanelUrl("notes-pro:board", { threadId: "" })).toBe(
      "/notes-pro:board?obthread=",
    )
    expect(pluginPanelUrl("notes-pro:board", { threadId: null })).toBe(
      "/notes-pro:board",
    )
    // parse(builder(x)) is x.
    const built = pluginPanelUrl("notes-pro:board", {
      path: "/board",
      threadId: "",
      actionId: "open-board",
    })
    expect(
      pluginPanelUrl(
        "notes-pro:board",
        parsePluginLaunch(built.split("?")[1] ?? "") ?? {},
      ),
    ).toBe(built)
  })
})

describe("a bound plugin pane follows the conversation open in the other pane", () => {
  test("rewrites the bound conversation when the chat beside it switches thread", () => {
    const after = followPluginPanels(pair("/chat?thread=ses_b", PANEL))
    expect(boundOf(after)).toBe("ses_b")
    // One pair entry, primary untouched, everything else of the pane kept.
    expect(after).toBe(
      pair(
        "/chat?thread=ses_b",
        "/notes-pro:board?obaction=open-board&obthread=ses_b",
      ),
    )
  })

  test("an already-consistent pair is returned untouched", () => {
    const same = pair(
      "/chat?thread=ses_b",
      "/notes-pro:board?obaction=open-board&obthread=ses_b",
    )
    expect(followPluginPanels(same)).toBe(same)
    expect(followPluginPanels("/chat?thread=ses_a")).toBe("/chat?thread=ses_a")
  })

  test("a chat with no conversation open says so; another page says nothing", () => {
    expect(boundOf(followPluginPanels(pair("/chat", PANEL)))).toBe("")
    // The bound marker survives an empty conversation (still bound).
    expect(
      parsePluginLaunch(
        "?" +
          (
            new URL(
              followPluginPanels(pair("/chat", PANEL)),
              "http://x",
            ).searchParams.get("split") ?? ""
          ).split("?")[1],
      ),
    ).toEqual({ path: null, actionId: "open-board", threadId: "" })
    // Config, Apps or another plugin page in the other pane: the pane keeps
    // the conversation it was last told about.
    expect(followPluginPanels(pair("/config/plugins", PANEL))).toBe(
      pair("/config/plugins", PANEL),
    )
    // Another workspace tab carries the same thread (the shell keeps it).
    expect(
      boundOf(followPluginPanels(pair("/desktop?thread=ses_c", PANEL))),
    ).toBe("ses_c")
  })

  test("after a swap the same rule holds from the other side", () => {
    const after = followPluginPanels(
      pair("/notes-pro:board?obthread=ses_a", "/chat?thread=ses_b"),
    )
    expect(after).toBe(
      pair("/notes-pro:board?obthread=ses_b", "/chat?thread=ses_b"),
    )
    // Two bound panes and no chat: nothing to follow.
    const two = pair("/a:x?obthread=ses_a", "/b:y?obthread=ses_b")
    expect(followPluginPanels(two)).toBe(two)
  })
})

describe("what the plugin frame is told", () => {
  test("the context names the plugin, the action and the conversation", () => {
    const launch = parsePluginLaunch("?obaction=open-board&obthread=ses_a")
    expect(
      pluginFrameContext("notes-pro", launch, {
        id: "ses_a",
        title: "Notes de réunion",
        persona: "Assistant",
        busy: false,
        folder: { id: "d1", name: "Billing team" },
        project: {
          id: "p-billing",
          slug: "billing",
          name: "Billing Platform",
          inherited: true,
        },
      }),
    ).toEqual({
      plugin: { id: "notes-pro" },
      action: { id: "open-board" },
      thread: {
        id: "ses_a",
        title: "Notes de réunion",
        persona: "Assistant",
        folder: { id: "d1", name: "Billing team" },
        project: {
          id: "p-billing",
          slug: "billing",
          name: "Billing Platform",
          inherited: true,
        },
      },
    })
    // Before the chat's list has loaded the id is known, the rest is not.
    expect(pluginFrameContext("notes-pro", launch).thread).toEqual({
      id: "ses_a",
      title: "",
      persona: null,
      folder: null,
      project: null,
    })
    expect(pluginFrameContext("notes-pro", null).thread).toBeNull()
    expect(
      pluginFrameContext("notes-pro", parsePluginLaunch("?obthread=")).thread,
    ).toBeNull()
    expect(
      pluginFrameContext("notes-pro", launch, {
        id: "ses_a",
        title: "x".repeat(600),
        persona: null,
        busy: false,
      }).thread?.title,
    ).toHaveLength(500)
  })

  test("the frame URL carries the launch for the page server's first answer", () => {
    const launch = parsePluginLaunch("?obaction=open-board&obthread=ses_a")
    const context = pluginFrameContext("notes-pro", launch, {
      id: "ses_a",
      title: "Notes & détail",
      persona: "Reviewer",
      busy: false,
      folder: { id: "d1", name: "Billing team" },
      project: {
        id: "p-billing",
        slug: "billing",
        name: "Billing Platform",
        inherited: true,
      },
    })
    const url = new URL(
      pluginFrameQuery("/api/pages/_frame/tok/board?lang=fr", context),
      "http://x",
    )
    expect(url.pathname).toBe("/api/pages/_frame/tok/board")
    expect(url.searchParams.get("lang")).toBe("fr")
    expect(url.searchParams.get("obplugin")).toBe("notes-pro")
    expect(url.searchParams.get("obaction")).toBe("open-board")
    expect(url.searchParams.get("obthread")).toBe("ses_a")
    expect(url.searchParams.get("obtitle")).toBe("Notes & détail")
    expect(url.searchParams.get("obpersona")).toBe("Reviewer")
    expect(url.searchParams.get("obfolderid")).toBe("d1")
    expect(url.searchParams.get("obfolder")).toBe("Billing team")
    expect(url.searchParams.get("obproject")).toBe("billing")
    expect(url.searchParams.get("obprojectid")).toBe("p-billing")
    expect(url.searchParams.get("obprojectname")).toBe("Billing Platform")
    expect(url.searchParams.get("obprojectinherited")).toBe("1")
    // An absolute frame URL (a dedicated pages origin) keeps its origin.
    expect(
      pluginFrameQuery(
        "https://pages.example/api/pages/_frame/tok/",
        pluginFrameContext("p", null),
      ).startsWith("https://pages.example/api/pages/_frame/tok/?obplugin=p"),
    ).toBe(true)
    // No conversation: the URL says nothing about one.
    expect(
      pluginFrameQuery("/api/pages/_frame/tok/", {
        plugin: { id: "p" },
        action: { id: null },
        thread: null,
      }),
    ).toBe("/api/pages/_frame/tok/?obplugin=p")
  })
})
