import { describe, expect, test } from "bun:test"
import { allSame, identityOf, sameImage } from "./image-identity"

const image = (id: string, layers: string[], env: string[] = ["A=1"]) => ({
  id,
  layers,
  config: { Env: env, Cmd: ["bun", "x"] },
})

describe("image identity", () => {
  test("the same ID is the same image", () => {
    expect(sameImage(image("a", ["l1"]), image("a", ["l1"]))).toBe(true)
  })

  test("a rebuilt image with a new ID is the same image when its content is", () => {
    expect(sameImage(image("a", ["l1", "l2"]), image("b", ["l1", "l2"]))).toBe(
      true,
    )
  })

  test("a different layer chain is a different image", () => {
    expect(sameImage(image("a", ["l1", "l2"]), image("b", ["l1", "l3"]))).toBe(
      false,
    )
    expect(sameImage(image("a", ["l1"]), image("b", ["l1", "l2"]))).toBe(false)
  })

  test("the same layers with a different configuration is a different image", () => {
    expect(sameImage(image("a", ["l1"]), image("b", ["l1"], ["A=2"]))).toBe(
      false,
    )
  })

  test("an unreadable side is unknown, never a guess", () => {
    expect(sameImage(null, image("a", []))).toBeNull()
    expect(sameImage(image("a", []), null)).toBeNull()
    expect(sameImage(null, null)).toBeNull()
  })

  test("identityOf accepts only a complete inspect record", () => {
    const record = {
      Id: "sha256:abc",
      RootFS: { Layers: ["sha256:1", "sha256:2"] },
      Config: { Env: ["A=1"] },
    }
    expect(identityOf(record)).toEqual({
      id: "sha256:abc",
      layers: ["sha256:1", "sha256:2"],
      config: { Env: ["A=1"] },
    })
    expect(identityOf(null)).toBeNull()
    expect(identityOf({ ...record, Id: "" })).toBeNull()
    expect(identityOf({ ...record, RootFS: {} })).toBeNull()
    expect(
      identityOf({ ...record, RootFS: { Layers: ["sha256:1", 7] } }),
    ).toBeNull()
    expect(identityOf({ ...record, Config: null })).toBeNull()
  })

  test("allSame keeps something running only when every verdict is provably true", () => {
    expect(allSame([true, true])).toBe(true)
    expect(allSame([true, false])).toBe(false)
    expect(allSame([true, null])).toBe(false)
    expect(allSame([])).toBe(false)
  })
})
