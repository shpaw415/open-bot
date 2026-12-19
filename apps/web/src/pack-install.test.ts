import { expect, test } from "bun:test"
import { packInstall } from "./pack-install"

test("an ordinary install carries no pack copy and loses no control", () => {
  expect(packInstall({}, true)).toBeNull()
  expect(packInstall({ managed: false, packReleased: false }, false)).toBeNull()
})

test("an install a pack provides is the pack's to change and to remove", () => {
  for (const fr of [true, false]) {
    const copy = packInstall({ managed: true }, fr)
    expect(copy).not.toBeNull()
    // Held: nothing personal changes it, removal included.
    expect(copy?.switchTitle).toBeString()
    expect(copy?.updateTitle).toBeString()
    expect(copy?.removeTitle).toBeString()
    expect(copy?.chip.color).toBe("secondary")
    expect(copy?.chip.label).toBe(fr ? "Pack d’équipe" : "Team pack")
  }
})

test("an install a removed pack left behind keeps exactly one control: removal", () => {
  for (const fr of [true, false]) {
    const copy = packInstall({ managed: false, packReleased: true }, fr)
    expect(copy).not.toBeNull()
    expect(copy?.switchTitle).toBeString()
    expect(copy?.updateTitle).toBeString()
    expect(copy?.removeTitle).toBeNull()
    expect(copy?.chip.color).toBe("warning")
    expect(copy?.chip.label).toBe(fr ? "Pack retiré" : "Pack removed")
    // Both say the way out.
    expect(copy?.chip.title).toContain(fr ? "supprimez-la" : "remove it")
    expect(copy?.switchTitle).toContain(fr ? "supprimez-la" : "remove it")
  }
})

test("a pack that provides the install again wins over an older release", () => {
  expect(
    packInstall({ managed: true, packReleased: true }, false)?.removeTitle,
  ).toBeString()
})
