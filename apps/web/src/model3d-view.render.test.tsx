import { afterAll, afterEach, expect, spyOn, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { act } from "react"
import * as three from "three"
import { GLTFLoader, type GLTF } from "three/examples/jsm/loaders/GLTFLoader.js"
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js"
import { Model3dView } from "./Model3dView"

const own = !GlobalRegistrator.isRegistered
if (own) GlobalRegistrator.register({ url: "http://localhost/" })
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const { createRoot } = await import("react-dom/client")
afterAll(async () => {
  if (own) await GlobalRegistrator.unregister()
})

const cleanup: Array<() => void> = []
afterEach(() => {
  while (cleanup.length) cleanup.pop()?.()
})

function fixture() {
  const host = document.body.appendChild(document.createElement("div"))
  const root = createRoot(host)
  const frames = new Map<number, FrameRequestCallback>()
  let count = 0,
    renders = 0,
    disposed = 0
  const renderer = spyOn(three, "WebGLRenderer").mockImplementation((() => ({
    domElement: document.createElement("canvas"),
    setPixelRatio() {},
    setSize() {},
    render() {
      renders++
    },
    dispose() {
      disposed++
    },
  })) as never)
  const controls = spyOn(OrbitControls.prototype, "dispose")
  const raf = spyOn(globalThis, "requestAnimationFrame").mockImplementation(
    (cb) => {
      frames.set(++count, cb)
      return count
    },
  )
  const cancel = spyOn(globalThis, "cancelAnimationFrame").mockImplementation(
    (id) => {
      frames.delete(id)
    },
  )
  const fetcher = spyOn(globalThis, "fetch").mockImplementation((async (
    input,
  ) => {
    const url = input instanceof Request ? input.url : String(input)
    if (url.includes("missing")) return new Response(null, { status: 404 })
    return Response.json({ asset: { version: "2.0" }, scenes: [{}] })
  }) as typeof fetch)
  cleanup.push(() => {
    renderer.mockRestore()
    controls.mockRestore()
    raf.mockRestore()
    cancel.mockRestore()
    fetcher.mockRestore()
  })
  const show = async (src: string) => {
    await act(async () => root.render(<Model3dView src={src} />))
    await act(async () => {
      await Bun.sleep(10)
    })
  }
  async function close() {
    await act(async () => root.unmount())
    host.remove()
  }
  function step() {
    const queued = [...frames.values()]
    frames.clear()
    for (const cb of queued) cb(performance.now())
  }
  return {
    show,
    close,
    host,
    frames,
    step,
    controls,
    fetcher,
    renderer,
    rendered: () => renders,
    disposed: () => disposed,
  }
}

test("a denied model fetch leaves no canvas or active controls", async () => {
  const f = fixture()
  try {
    await f.show("http://localhost/missing.glb")
    expect(f.host.textContent).toContain("Could not load")
    expect(f.host.querySelector("canvas")).toBeNull()
    expect(f.disposed()).toBe(f.renderer.mock.calls.length)
  } finally {
    await f.close()
  }
})

test("static models settle, redraw on changes and release the viewer", async () => {
  const f = fixture()
  try {
    await f.show("http://localhost/first.glb")
    expect(f.host.querySelector("canvas")).toBeTruthy()
    f.step()
    f.step()
    expect(f.frames.size).toBe(0)
    const before = f.rendered()
    const canvas = f.host.querySelector("canvas")
    canvas?.dispatchEvent(new WheelEvent("wheel", { deltaY: 45 }))
    f.step()
    expect(f.rendered()).toBeGreaterThan(before)
  } finally {
    await f.close()
  }
  expect(f.frames.size).toBe(0)
  expect(f.controls).toHaveBeenCalledTimes(1)
  expect(f.disposed()).toBe(1)
})

test("source changes cancel pending model downloads", async () => {
  const f = fixture()
  const stalled = Promise.withResolvers<Response>()
  let signal: AbortSignal | null | undefined
  f.fetcher.mockImplementationOnce((async (input, init) => {
    signal = init?.signal ?? (input instanceof Request ? input.signal : null)
    return stalled.promise
  }) as typeof fetch)
  try {
    await f.show("http://localhost/first.glb")
    await f.show("http://localhost/second.glb")
    expect(signal?.aborted).toBe(true)
    expect(f.host.querySelectorAll("canvas")).toHaveLength(1)
  } finally {
    stalled.resolve(new Response(null, { status: 404 }))
    await f.close()
  }
})

test("a parse finishing after unmount disposes shared geometry, textures and material once", async () => {
  const f = fixture()
  const late = Promise.withResolvers<GLTF>()
  const parse = spyOn(GLTFLoader.prototype, "parseAsync").mockReturnValue(
    late.promise,
  )
  const map = new three.Texture()
  const material = new three.MeshStandardMaterial({ map })
  const geometry = new three.BoxGeometry()
  const disposed = [geometry, material, map].map((item) =>
    spyOn(item, "dispose"),
  )
  const scene = new three.Group()
  scene.add(
    new three.Mesh(geometry, material),
    new three.Mesh(geometry, material),
  )
  try {
    await f.show("http://localhost/old.glb")
    expect(parse).toHaveBeenCalledTimes(1)
    await f.close()
    late.resolve({ scene, scenes: [scene] } as GLTF)
    await late.promise
    for (const spy of disposed) expect(spy).toHaveBeenCalledTimes(1)
    expect(f.renderer).not.toHaveBeenCalled()
  } finally {
    parse.mockRestore()
    await f.close()
  }
})

test("texture disposal runs while the renderer can still release its WebGL handles", async () => {
  const f = fixture()
  const scene = new three.Group()
  const map = new three.Texture()
  const material = new three.MeshStandardMaterial({ map })
  scene.add(new three.Mesh(new three.BoxGeometry(), material))
  const parse = spyOn(GLTFLoader.prototype, "parseAsync").mockResolvedValue({
    scene,
    scenes: [scene],
  } as GLTF)
  const released: number[] = []
  map.addEventListener("dispose", () => released.push(f.disposed()))
  try {
    await f.show("http://localhost/textured.glb")
    expect(f.rendered()).toBeGreaterThan(0)
  } finally {
    await f.close()
    parse.mockRestore()
  }
  expect(released).toEqual([0])
  expect(f.disposed()).toBe(1)
})
