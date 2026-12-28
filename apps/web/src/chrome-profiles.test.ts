import { expect, test } from "bun:test"
import {
  type ChromeProfiles,
  labelAllowed,
  profileChoice,
  suggestedLabel,
  viewerPathMatches,
} from "./chrome-profiles"

const root = "ses_test"
const base = `desktop/view/websockify?token=${root}`
const epoch = `&epoch=${crypto.randomUUID()}`
const profiles: ChromeProfiles = {
  enabled: true,
  sessionId: root,
  generation: 5,
  selected: "personal",
  profiles: [
    { id: "work", label: "Work", state: "ready", revision: 4 },
    {
      id: "personal",
      label: "Profile 1",
      state: "ready",
      revision: 5,
      inUse: root,
    },
    {
      id: "busy",
      label: "Other",
      state: "ready",
      revision: 3,
      inUse: "ses_other",
    },
    { id: "unchecked", label: "Unchecked", state: "review", revision: 7 },
  ],
}

test("only the exact screen or login wire may carry a single trailing epoch", () => {
  for (const suffix of ["", epoch]) {
    expect(viewerPathMatches(base + suffix, root)).toBe(true)
    expect(viewerPathMatches(`${base}&login=q${suffix}`, root, "q")).toBe(true)
    expect(viewerPathMatches(`${base}&login=q${suffix}`, root)).toBe(false)
    expect(viewerPathMatches(`${base}&login=q${suffix}`, root, "other")).toBe(
      false,
    )
  }
  for (const suffix of [
    epoch + epoch,
    "&epoch=abc",
    `&token=${root}`,
    `${epoch}&login=q`,
    `${epoch}#fragment`,
    "&login=q",
    "&epoch=",
    "\n",
  ]) {
    expect(viewerPathMatches(base + suffix, root)).toBe(false)
  }
  expect(viewerPathMatches(base + epoch, "ses_other")).toBe(false)
  expect(viewerPathMatches(undefined, root)).toBe(false)
})

test("Google profile choice contains only the selection and current revisions", () => {
  expect(profileChoice(profiles, "work", "secret")).toEqual({
    profileId: "work",
    profileGeneration: 5,
    profileRevision: 4,
  })
  expect(profileChoice(profiles, "default", "")).toEqual({
    profileId: "default",
    profileGeneration: 5,
  })
  expect(profileChoice(profiles, "personal", "")?.profileRevision).toBe(5)
  expect(profileChoice(profiles, "create", "  Home  ")).toEqual({
    profileId: "create",
    profileGeneration: 5,
    profileLabel: "Home",
  })
  for (const id of ["paused", "unchecked", "busy", "unknown", ""])
    expect(profileChoice(profiles, id, "")).toBeUndefined()
})

test("names are distinct after normalization, including default labels", () => {
  for (const name of [
    "",
    "  ",
    "WORK",
    "Ｗork",
    "wOrK ",
    "Home\n",
    "secret\u202e",
    "Default",
    " PAR DÉFAUT",
    "A".repeat(41),
  ]) {
    expect(labelAllowed(profiles, name)).toBe(false)
    expect(profileChoice(profiles, "create", name)).toBeUndefined()
  }
  expect(labelAllowed(profiles, "Work", "work")).toBe(true)
  expect(suggestedLabel(profiles, true)).toBe("Profile 2")
  expect(suggestedLabel(profiles, false)).toBe("Profil 1")
})
