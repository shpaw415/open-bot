import { describe, expect, test } from "bun:test"
import {
  allSame,
  createdAfter,
  epochMillis,
  identityOf,
  runningContainerOf,
  sameImage,
  sha256,
  sidecarVerdict,
  unchangedSinceStart,
  upToDate,
} from "./image-identity"

const OCI_MANIFEST = "application/vnd.oci.image.manifest.v1+json"
const OCI_INDEX = "application/vnd.oci.image.index.v1+json"

const image = (
  id: string,
  layers: string[],
  env: string[] = ["A=1"],
  manifest: string | null = null,
) => ({
  id,
  manifest,
  layers,
  config: { Env: env, Cmd: ["bun", "x"] },
})
const byManifest = (manifest: string) =>
  image(`sha256:${manifest}`, [], ["A=1"], `sha256:${manifest}`)

describe("image identity", () => {
  test("the same platform manifest is the same image, whatever else moved", () => {
    expect(sameImage(byManifest("m1"), byManifest("m1"))).toBe(true)
    // A rebuilt image with a new ID and a record the daemon already dropped.
    expect(
      sameImage(byManifest("m1"), {
        id: "sha256:old",
        manifest: "sha256:m1",
        layers: [],
        config: null,
      }),
    ).toBe(true)
  })

  test("a different platform manifest is a different image", () => {
    expect(sameImage(byManifest("m1"), byManifest("m2"))).toBe(false)
    expect(
      sameImage(byManifest("m1"), { ...byManifest("m2"), layers: ["l1"] }),
    ).toBe(false)
  })

  test("without platform manifests, the same ID is the same image", () => {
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

  test("one side without a manifest falls back to layers and configuration", () => {
    const built = image("a", ["l1"], ["A=1"], "sha256:m1")
    expect(sameImage(built, image("b", ["l1"], ["A=2"]))).toBe(false)
    expect(sameImage(built, image("b", ["l1"]))).toBe(true)
    expect(sameImage(built, { ...image("b", []), config: null })).toBeNull()
  })

  test("an unreadable side is unknown, never a guess", () => {
    expect(sameImage(null, image("a", []))).toBeNull()
    expect(sameImage(image("a", []), null)).toBeNull()
    expect(sameImage(null, null)).toBeNull()
  })

  test("identityOf reads the platform manifest and nothing masquerading as one", () => {
    const base = {
      Id: "sha256:abc",
      RootFS: { Layers: ["sha256:1", "sha256:2"] },
      Config: { Env: ["A=1"] },
    }
    expect(
      identityOf({
        ...base,
        Descriptor: { mediaType: OCI_MANIFEST, digest: "sha256:abc" },
      }),
    ).toEqual({
      id: "sha256:abc",
      manifest: "sha256:abc",
      layers: ["sha256:1", "sha256:2"],
      config: { Env: ["A=1"] },
    })
    // Without --platform the descriptor is the index, which changes on every
    // rebuild: not an identity.
    expect(
      identityOf({
        ...base,
        Descriptor: { mediaType: OCI_INDEX, digest: "sha256:idx" },
      })?.manifest,
    ).toBeNull()
    expect(identityOf({ ...base })?.manifest).toBeNull()
    expect(
      identityOf({
        ...base,
        Descriptor: { MediaType: OCI_MANIFEST, Digest: "sha256:go" },
      })?.manifest,
    ).toBe("sha256:go")
    expect(
      identityOf({
        ...base,
        Descriptor: { mediaType: OCI_MANIFEST, digest: "not-a-digest" },
      })?.manifest,
    ).toBeNull()
  })

  test("identityOf accepts only a complete inspect record", () => {
    const record = {
      Id: "sha256:abc",
      RootFS: { Layers: ["sha256:1", "sha256:2"] },
      Config: { Env: ["A=1"] },
    }
    expect(identityOf(null)).toBeNull()
    expect(identityOf({ ...record, Id: "" })).toBeNull()
    expect(identityOf({ ...record, RootFS: {} })).toBeNull()
    expect(
      identityOf({ ...record, RootFS: { Layers: ["sha256:1", 7] } }),
    ).toBeNull()
  })

  test("allSame keeps something running only when every verdict is provably true", () => {
    expect(allSame([true, true])).toBe(true)
    expect(allSame([true, false])).toBe(false)
    expect(allSame([true, null])).toBe(false)
    expect(allSame([])).toBe(false)
  })

  test("a timestamp keeps its order past the milliseconds docker reports", () => {
    const base = Date.parse("2026-12-19T02:05:50.123Z")
    expect(epochMillis("2026-12-19T02:05:50.123456789Z")).toBe(base)
    expect(epochMillis("2026-12-19T02:05:50.124Z")).toBe(base + 1)
    expect(epochMillis("2026-12-19T03:05:50.123456789+01:00")).toBe(base)
    expect(epochMillis("2026-12-19T02:05:50Z")).toBe(base - 123)
    expect(epochMillis("yesterday")).toBeNull()
    expect(epochMillis("")).toBeNull()
  })

  test("created after is unknown when either side is unknown", () => {
    expect(createdAfter("2026-12-19T02:06:00Z", 1)).toBe(true)
    expect(
      createdAfter("2026-12-19T02:06:00Z", Date.parse("2026-12-19T02:06:00Z")),
    ).toBe(false)
    expect(createdAfter("2026-12-19T02:06:00Z", null)).toBeNull()
    expect(createdAfter("nope", 1)).toBeNull()
  })

  test("up to date needs every image and the current control plane", () => {
    expect(
      upToDate({ images: [true, true], createdByCurrentControl: true }),
    ).toBe(true)
    expect(
      upToDate({ images: [true, true], createdByCurrentControl: false }),
    ).toBe(false)
    expect(
      upToDate({ images: [true, true], createdByCurrentControl: null }),
    ).toBe(false)
    expect(
      upToDate({ images: [true, null], createdByCurrentControl: true }),
    ).toBe(false)
    expect(upToDate({ images: [], createdByCurrentControl: true })).toBe(false)
  })

  test("sha256 of a file's bytes", () => {
    expect(sha256("")).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    )
  })

  test("a sidecar is absent only on docker's own no-such-container", () => {
    expect(sidecarVerdict({ code: 0, stdout: "true\n" })).toBe("running")
    // The static CLI in the control image and the host CLI spell it differently.
    expect(
      sidecarVerdict({
        code: 1,
        stdout: "",
        stderr: "Error: No such object: ob-vk-x\n",
      }),
    ).toBe("absent")
    expect(
      sidecarVerdict({
        code: 1,
        stdout: "",
        stderr: "error: no such container: ob-vk-x\n",
      }),
    ).toBe("absent")
    expect(sidecarVerdict({ code: 0, stdout: "false\n" })).toBe("unknown")
    expect(sidecarVerdict({ code: 1, stdout: "", stderr: "" })).toBe("unknown")
    expect(
      sidecarVerdict({
        code: 1,
        stdout: "",
        stderr: "Cannot connect to the Docker daemon\n",
      }),
    ).toBe("unknown")
    // A timeout gives no exit code at all.
    expect(sidecarVerdict({ code: 1, stdout: "" })).toBe("unknown")
  })

  test("a running container carries its image's identity itself", () => {
    const record = {
      State: { Running: true },
      Image: "sha256:old",
      Created: "2026-12-19T02:05:50.123456789Z",
      ImageManifestDescriptor: {
        MediaType: OCI_MANIFEST,
        Digest: "sha256:m1",
        Size: 6178,
      },
    }
    const gone = () => null
    // The image record is gone; the manifest digest still names the content.
    expect(runningContainerOf(record, gone)).toEqual({
      created: "2026-12-19T02:05:50.123456789Z",
      image: {
        id: "sha256:old",
        manifest: "sha256:m1",
        layers: [],
        config: null,
      },
    })
    expect(
      sameImage(
        byManifest("m1"),
        runningContainerOf(record, gone)?.image ?? null,
      ),
    ).toBe(true)
    // While the record is readable it fills in the fallback fields.
    expect(
      runningContainerOf(record, (ref) => image(ref, ["l1"]))?.image,
    ).toEqual({
      id: "sha256:old",
      manifest: "sha256:m1",
      layers: ["l1"],
      config: { Env: ["A=1"], Cmd: ["bun", "x"] },
    })
    // A descriptor that is an index is no identity; the record's is used.
    expect(
      runningContainerOf(
        {
          ...record,
          ImageManifestDescriptor: { MediaType: OCI_INDEX, Digest: "sha256:i" },
        },
        (ref) => image(ref, ["l1"], ["A=1"], "sha256:m2"),
      )?.image.manifest,
    ).toBe("sha256:m2")
    expect(
      runningContainerOf({ ...record, State: { Running: false } }, gone),
    ).toBeNull()
    expect(runningContainerOf({ ...record, Image: 7 }, gone)).toBeNull()
    expect(runningContainerOf({ ...record, Created: "" }, gone)).toBeNull()
    expect(runningContainerOf(null, gone)).toBeNull()
  })

  test("unchanged since start needs every time, and is false after one write", () => {
    const start = Date.parse("2026-12-19T02:00:00Z")
    expect(
      unchangedSinceStart({ modified: [start - 1, start], startedAt: start }),
    ).toBe(true)
    expect(
      unchangedSinceStart({ modified: [start + 1], startedAt: start }),
    ).toBe(false)
    expect(
      unchangedSinceStart({ modified: [null], startedAt: start }),
    ).toBeNull()
    expect(
      unchangedSinceStart({ modified: [start], startedAt: null }),
    ).toBeNull()
    expect(unchangedSinceStart({ modified: [], startedAt: start })).toBe(true)
  })
})
