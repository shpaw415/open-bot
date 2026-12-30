import { useDashboardText } from "./dashboard-language"
import Box from "@shpaw415/mui-lite/Box"
import { CircularProgress } from "@shpaw415/mui-lite/Progress"
import Typography from "@shpaw415/mui-lite/Typography"
import { useEffect, useRef, useState } from "react"
import type {
  Material,
  Mesh,
  MeshStandardMaterial,
  Object3D,
  SkinnedMesh,
  Texture,
} from "three"
import { MediaDownloadButton } from "./MediaDownload"
import Stack from "./stack"

// glTF nodes can share geometry, materials and images across scenes. A late
// parse result also needs releasing, even if no renderer was ever created.
function disposeModel(scenes: Object3D[]) {
  const resources = new Set<{ dispose(): void }>()
  const images = new Set<ImageBitmap>()
  function addMaterial(material: Material) {
    if (!material || resources.has(material)) return
    resources.add(material)
    for (const value of Object.values(material)) {
      const texture = value as Texture | undefined
      if (!texture?.isTexture) continue
      resources.add(texture)
      if (
        typeof ImageBitmap !== "undefined" &&
        texture.image instanceof ImageBitmap
      )
        images.add(texture.image)
    }
  }
  for (const scene of scenes) {
    scene.traverse((node) => {
      const mesh = node as SkinnedMesh
      if (mesh.geometry) resources.add(mesh.geometry)
      if (mesh.skeleton) resources.add(mesh.skeleton)
      if (Array.isArray(mesh.material)) mesh.material.forEach(addMaterial)
      else addMaterial(mesh.material)
    })
  }
  for (const resource of resources) resource.dispose()
  for (const image of images) image.close()
}

export function Model3dView({ src, alt }: { src: string; alt?: string }) {
  const { tr } = useDashboardText()
  const holder = useRef<HTMLDivElement | null>(null)
  const [state, setState] = useState<"loading" | "ready" | "error">("loading")

  useEffect(() => {
    const element = holder.current
    if (!element) return
    const stop = new AbortController()
    const cleanup: (() => void)[] = []
    function release() {
      stop.abort()
      while (cleanup.length) cleanup.pop()?.()
    }
    function failed() {
      if (stop.signal.aborted) return
      release()
      setState("error")
    }

    setState("loading")
    void (async () => {
      try {
        const [three, { GLTFLoader }, { OrbitControls }] = await Promise.all([
          import("three"),
          import("three/examples/jsm/loaders/GLTFLoader.js"),
          import("three/examples/jsm/controls/OrbitControls.js"),
        ])
        if (stop.signal.aborted) return
        // Own the download independently of other viewers of the same URL.
        // FileLoader shares its first request's abort signal across callers.
        const response = await fetch(src, { signal: stop.signal })
        if (!response.ok) {
          void response.body?.cancel().catch(() => {})
          throw new Error(tr("Model unavailable"))
        }
        const bytes = await response.arrayBuffer()
        if (stop.signal.aborted) return
        const gltf = await new GLTFLoader().parseAsync(
          bytes,
          three.LoaderUtils.extractUrlBase(src),
        )
        cleanup.push(() => disposeModel(gltf.scenes))
        if (stop.signal.aborted) return release()
        const root = gltf.scene

        const width = element.clientWidth || 320
        const height = element.clientHeight || 240
        const scene = new three.Scene()
        const camera = new three.PerspectiveCamera(
          45,
          width / height,
          0.1,
          5000,
        )
        const renderer = new three.WebGLRenderer({
          antialias: true,
          alpha: true,
        })
        // Release model textures first, while their WebGL handles are still
        // tracked in the renderer's properties.
        cleanup.unshift(() => {
          renderer.domElement.remove()
          renderer.dispose()
        })
        renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))
        renderer.setSize(width, height)
        element.appendChild(renderer.domElement)

        scene.add(new three.AmbientLight(0xffffff, 0.45))
        const key = new three.DirectionalLight(0xffffff, 2.2)
        key.position.set(2, 3, 4)
        scene.add(key)
        const fill = new three.DirectionalLight(0xffffff, 0.7)
        fill.position.set(-3, -1, -2)
        scene.add(fill)

        const controls = new OrbitControls(camera, renderer.domElement)
        cleanup.push(() => controls.dispose())
        controls.enableDamping = true
        controls.dampingFactor = 0.08
        // OrbitControls pins touch-action:none, which eats every vertical
        // scroll gesture on touch screens (two stacked viewers made the chat
        // unscrollable on mobile). pan-y lets the browser keep vertical
        // panning: one-finger drag scrolls the page, horizontal drag rotates,
        // pinch still zooms through the controls.
        renderer.domElement.style.touchAction = "pan-y"

        root.traverse((node) => {
          const mesh = node as Mesh
          if (!mesh.isMesh || !mesh.geometry) return
          const geometry = mesh.geometry
          if (!geometry.attributes.normal) geometry.computeVertexNormals()
          const materials = Array.isArray(mesh.material)
            ? mesh.material
            : [mesh.material]
          for (const material of materials) {
            const standard = material as MeshStandardMaterial
            if (!standard?.isMeshStandardMaterial) continue
            if (!standard.vertexColors) standard.color.set(0xffffff)
            standard.roughness ??= 0.65
            standard.metalness ??= 0.05
          }
        })
        scene.add(root)

        const box = new three.Box3().setFromObject(root)
        const sphere = box.getBoundingSphere(new three.Sphere())
        const center = sphere.center
        const radius = Math.max(sphere.radius, 0.001)
        camera.near = radius / 100
        camera.far = radius * 100
        camera.updateProjectionMatrix()
        camera.position.set(
          center.x + radius * 1.9,
          center.y + radius * 1.4,
          center.z + radius * 2.4,
        )
        controls.target.copy(center)
        controls.update()

        // OrbitControls emits change while damping settles. An idle model
        // needs no frame until the camera, size or WebGL context changes.
        let frame: number | undefined
        const invalidate = () => {
          if (frame !== undefined || stop.signal.aborted) return
          frame = requestAnimationFrame(() => {
            frame = undefined
            try {
              controls.update()
              renderer.render(scene, camera)
            } catch {
              failed()
            }
          })
        }
        const observer = new ResizeObserver(() => {
          const nextWidth = element.clientWidth || width
          const nextHeight = element.clientHeight || height
          camera.aspect = nextWidth / nextHeight
          camera.updateProjectionMatrix()
          renderer.setSize(nextWidth, nextHeight)
          invalidate()
        })
        cleanup.push(() => {
          if (frame !== undefined) cancelAnimationFrame(frame)
          observer.disconnect()
          controls.removeEventListener("change", invalidate)
          renderer.domElement.removeEventListener(
            "webglcontextrestored",
            invalidate,
          )
        })
        observer.observe(element)
        controls.addEventListener("change", invalidate)
        renderer.domElement.addEventListener("webglcontextrestored", invalidate)
        renderer.render(scene, camera)
        setState("ready")
      } catch {
        failed()
      }
    })()
    return release
  }, [src])

  return (
    <Box
      className="ob-media-box"
      sx={{
        position: "relative",
        width: "100%",
        height: { xs: 220, sm: 300 },
        borderRadius: 1,
        overflow: "hidden",
        border: "1px solid",
        borderColor: "divider",
        bgcolor: "background.default",
        touchAction: "pan-y",
      }}
      title={alt || tr("3D model")}
    >
      <div
        ref={holder}
        style={{ position: "absolute", inset: 0 }}
        aria-label={alt || tr("3D model")}
        role="img"
      />
      <MediaDownloadButton src={src} />
      {state === "loading" ? (
        <Stack
          alignItems="center"
          justifyContent="center"
          sx={{ position: "absolute", inset: 0, pointerEvents: "none" }}
        >
          {/* mui-lite numeric size is rem — "26px", never 26 */}
          <CircularProgress size="26px" />
        </Stack>
      ) : null}
      {state === "error" ? (
        <Stack
          alignItems="center"
          justifyContent="center"
          sx={{ position: "absolute", inset: 0, pointerEvents: "none" }}
        >
          <Typography variant="body2" color="textSecondary">
            {tr("Could not load this 3D model.")}
          </Typography>
        </Stack>
      ) : null}
    </Box>
  )
}
