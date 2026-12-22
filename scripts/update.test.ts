import { describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  bindMountedFiles,
  deriveControlState,
  fileDigestOf,
  parseComposeHash,
  parseComposeImages,
  parseUpdateArgs,
  recreateDecision,
  resolveHealthTarget,
} from "./update.ts"

describe("cross-platform updater", () => {
  test("parses --pull-viking, --force, --dev, --help, and unknown flags", () => {
    expect(parseUpdateArgs([])).toEqual({
      pullViking: false,
      force: false,
      dev: false,
      help: false,
      unknown: [],
    })
    expect(parseUpdateArgs(["--pull-viking", "--force", "--dev"])).toEqual({
      pullViking: true,
      force: true,
      dev: true,
      help: false,
      unknown: [],
    })
    expect(parseUpdateArgs(["-h", "--wat"])).toEqual({
      pullViking: false,
      force: false,
      dev: false,
      help: true,
      unknown: ["--wat"],
    })
  })

  test("resolves health URL and display URL safely across 127.0.0.1, 0.0.0.0, and HTTPS", () => {
    expect(resolveHealthTarget("")).toEqual({
      publishHost: "127.0.0.1",
      publishPort: 8787,
      healthUrl: "http://127.0.0.1:8787/api/health",
      displayUrl: "http://127.0.0.1:8787",
    })
    expect(
      resolveHealthTarget(
        "PUBLISH_HOST=0.0.0.0\nPUBLISH_PORT=9000\nOPEN_BOT_PUBLIC_URL=https://bot.example.com\n",
      ),
    ).toEqual({
      publishHost: "0.0.0.0",
      publishPort: 9000,
      healthUrl: "http://127.0.0.1:9000/api/health",
      displayUrl: "https://bot.example.com",
    })
  })

  test("package.json update scripts invoke cross-platform update.ts", () => {
    const pkg = JSON.parse(
      readFileSync(join(import.meta.dir, "../package.json"), "utf8"),
    )
    expect(pkg.scripts.update).toBe("bun scripts/update.ts")
    expect(pkg.scripts["update:dev"]).toBe("bun scripts/update.ts --dev")
  })
})

describe("control plane recreate decision", () => {
  const fresh = {
    running: true,
    healthy: true,
    sameImage: true,
    configHash: "abc123",
    containerHash: "abc123",
    configCurrent: true,
  }

  test("keeps a running container that a recreate would reproduce exactly", () => {
    expect(recreateDecision(fresh, false)).toBe("keep")
  })

  test("recreates when the image changed or cannot be read", () => {
    expect(recreateDecision({ ...fresh, sameImage: false }, false)).toBe(
      "recreate",
    )
    expect(recreateDecision({ ...fresh, sameImage: null }, false)).toBe(
      "recreate",
    )
  })

  test("recreates when the compose configuration changed or is unknown", () => {
    expect(recreateDecision({ ...fresh, configHash: "other" }, false)).toBe(
      "recreate",
    )
    expect(recreateDecision({ ...fresh, configHash: null }, false)).toBe(
      "recreate",
    )
    expect(recreateDecision({ ...fresh, containerHash: null }, false)).toBe(
      "recreate",
    )
  })

  test("recreates when a bind-mounted file differs or could not be read", () => {
    expect(recreateDecision({ ...fresh, configCurrent: false }, false)).toBe(
      "recreate",
    )
    expect(recreateDecision({ ...fresh, configCurrent: null }, false)).toBe(
      "recreate",
    )
  })

  test("recreates a container that is not running or not healthy", () => {
    expect(recreateDecision({ ...fresh, running: false }, false)).toBe(
      "recreate",
    )
    expect(recreateDecision({ ...fresh, healthy: false }, false)).toBe(
      "recreate",
    )
  })

  test("--force recreates regardless", () => {
    expect(recreateDecision(fresh, true)).toBe("recreate")
  })

  test("reads the service hash from what compose prints", () => {
    expect(parseComposeHash("open-bot f9ca7b\n", "open-bot")).toBe("f9ca7b")
    expect(parseComposeHash("other abc\nopen-bot f9ca7b\n", "open-bot")).toBe(
      "f9ca7b",
    )
    expect(parseComposeHash("", "open-bot")).toBeNull()
    expect(parseComposeHash("open-bot\n", "open-bot")).toBeNull()
    expect(parseComposeHash("other abc\n", "open-bot")).toBeNull()
  })

  test("the control image remains the only Compose image for the updater", () => {
    const compose = Bun.YAML.parse(
      readFileSync(join(import.meta.dir, "../deploy/compose.yml"), "utf8"),
    ) as { services: Record<string, { build: unknown }> }
    expect(Object.keys(compose.services)).toEqual(["open-bot"])
    expect(compose.services["open-bot"].build).toEqual({
      context: "..",
      dockerfile: "deploy/Dockerfile",
    })
  })

  test("the image reference is certain only for a single-image answer", () => {
    expect(parseComposeImages("deploy-open-bot\n")).toBe("deploy-open-bot")
    expect(parseComposeImages("\n")).toBeNull()
    expect(parseComposeImages(null)).toBeNull()
    expect(parseComposeImages("a\nb\n")).toBeNull()
  })
})

describe("bind-mounted files and digests", () => {
  test("only regular files the service bind-mounts are read at boot", () => {
    const dir = mkdtempSync(join(tmpdir(), "ob-mount-"))
    const file = join(dir, "ai.ts")
    writeFileSync(file, "export default {}\n")
    // A real unix socket, like the docker socket the control plane mounts.
    const socket = join(dir, "docker.sock")
    const listener = createServer()
    listener.listen(socket)
    const config = JSON.stringify({
      services: {
        "open-bot": {
          volumes: [
            { type: "bind", source: file, target: "/app/config/ai.ts" },
            { type: "bind", source: dir, target: "/data" },
            { type: "bind", source: socket, target: "/var/run/docker.sock" },
            { type: "bind", source: join(dir, "missing"), target: "/x" },
            { type: "volume", source: "data", target: "/y" },
          ],
        },
        other: {
          volumes: [
            { type: "bind", source: file, target: "/not-this-service" },
          ],
        },
      },
    })
    const mounted = bindMountedFiles(config)
    listener.close()
    expect(mounted?.map(({ source, target }) => ({ source, target }))).toEqual([
      { source: file, target: "/app/config/ai.ts" },
    ])
    expect(mounted?.[0]?.modified).toBeGreaterThan(0)
  })

  test("the docker socket mount is never a file to read", () => {
    const config = JSON.stringify({
      services: {
        "open-bot": {
          volumes: [
            { type: "bind", source: "/var/run/docker.sock", target: "/x" },
          ],
        },
      },
    })
    // On a host without that socket the source does not exist; either way it
    // is not a regular file to hash.
    expect(bindMountedFiles(config)).toEqual([])
  })

  test("unreadable or absent configuration is unknown, not empty", () => {
    expect(bindMountedFiles(null)).toBeNull()
    expect(bindMountedFiles("not json")).toBeNull()
    expect(bindMountedFiles("{}")).toEqual([])
  })

  test("reads the digest from sha256sum output and nothing else", () => {
    expect(fileDigestOf(`${"a".repeat(64)}  /app/config/ai.ts\n`)).toBe(
      "a".repeat(64),
    )
    expect(fileDigestOf("")).toBeNull()
    expect(fileDigestOf("sha256:abc  /x")).toBeNull()
    expect(fileDigestOf("error: No such container")).toBeNull()
  })
})

describe("control state from docker's answers", () => {
  const digest = "a".repeat(64)
  const started = "2026-12-19T02:00:00.500Z"
  const container = (
    state: object,
    extra: object = {},
    startedAt: string | null = started,
  ) =>
    JSON.stringify({
      State: startedAt === null ? state : { StartedAt: startedAt, ...state },
      Created: "2026-12-19T02:00:00Z",
      Image: "sha256:running",
      Config: { Labels: { "com.docker.compose.config-hash": "abc123" } },
      ...extra,
    })
  const identity = (id: string) => ({
    id,
    manifest: null,
    layers: ["l1"],
    config: { A: 1 },
  })
  const answers = {
    container: container({ Running: true }),
    images: "deploy-open-bot\n",
    hashes: "open-bot abc123\n",
    mounted: [
      {
        source: "/host/config/ai.ts",
        target: "/app/config/ai.ts",
        modified: 5,
      },
    ],
    digests: [{ running: digest, host: digest }],
    identity,
  }

  test("a healthy container on the built image, configuration and files is kept", () => {
    const state = deriveControlState(answers)
    expect(recreateDecision(state, false)).toBe("keep")
    expect(state).toEqual({
      running: true,
      healthy: true,
      sameImage: true,
      configHash: "abc123",
      containerHash: "abc123",
      configCurrent: true,
    })
  })

  test("same content under a new image ID is the same image", () => {
    const state = deriveControlState({
      ...answers,
      container: container({ Running: true }, { Image: "sha256:rebuilt" }),
    })
    expect(state.sameImage).toBe(true)
  })

  test("an image that cannot be read is unknown", () => {
    expect(
      deriveControlState({
        ...answers,
        container: container({ Running: true }, { Image: 7 }),
      }).sameImage,
    ).toBeNull()
    expect(
      deriveControlState({ ...answers, images: "a\nb\n" }).sameImage,
    ).toBeNull()
  })

  test("a dropped image record is no obstacle: the container carries its manifest", () => {
    // A rebuild moved the tag and the daemon dropped the record the running
    // container was created from. Its own descriptor still names the content.
    const built = {
      id: "sha256:new-index",
      manifest: "sha256:m1",
      layers: [],
      config: null,
    }
    const running = container(
      { Running: true },
      {
        Image: "sha256:old-index",
        ImageManifestDescriptor: {
          MediaType: "application/vnd.oci.image.manifest.v1+json",
          Digest: "sha256:m1",
        },
      },
    )
    const onlyTheBuilt = (ref: string) =>
      ref === "deploy-open-bot" ? built : null
    expect(
      deriveControlState({
        ...answers,
        container: running,
        identity: onlyTheBuilt,
      }).sameImage,
    ).toBe(true)
    expect(
      deriveControlState({
        ...answers,
        container: running,
        identity: () => ({ ...built, manifest: "sha256:m2" }),
      }).sameImage,
    ).toBe(false)
  })

  test("health is required, and its absence means no healthcheck", () => {
    expect(deriveControlState(answers).healthy).toBe(true)
    for (const status of ["healthy", "unhealthy", "starting"]) {
      expect(
        deriveControlState({
          ...answers,
          container: container({ Running: true, Health: { Status: status } }),
        }).healthy,
      ).toBe(status !== "unhealthy" && status !== "starting")
    }
  })

  test("a bind-mounted file that differs from the host recreates", () => {
    expect(
      deriveControlState({
        ...answers,
        digests: [{ running: digest, host: "b".repeat(64) }],
      }).configCurrent,
    ).toBe(false)
    expect(
      deriveControlState({
        ...answers,
        digests: [{ running: null, host: digest }],
      }).configCurrent,
    ).toBeNull()
    expect(
      deriveControlState({
        ...answers,
        digests: [],
      }).configCurrent,
    ).toBe(false)
  })

  test("no mounted file is nothing to compare; an unreadable list is unknown", () => {
    expect(
      deriveControlState({ ...answers, mounted: [], digests: [] })
        .configCurrent,
    ).toBe(true)
    expect(
      deriveControlState({ ...answers, mounted: null, digests: [] })
        .configCurrent,
    ).toBeNull()
  })

  test("a file written in place since the container started recreates", () => {
    // Same bytes in the container and on the host (the mount is the same
    // inode), but the running process imported the file before that write.
    const edited = container({
      Running: true,
      StartedAt: "2026-12-19T02:00:00.500Z",
    })
    const mounted = [
      {
        source: "/host/config/ai.ts",
        target: "/app/config/ai.ts",
        modified: Date.parse("2026-12-19T02:00:00Z"),
      },
    ]
    expect(
      deriveControlState({ ...answers, container: edited, mounted })
        .configCurrent,
    ).toBe(true)
    expect(
      deriveControlState({
        ...answers,
        container: edited,
        mounted: [
          { ...mounted[0], modified: Date.parse("2026-12-19T02:00:01Z") },
        ],
      }).configCurrent,
    ).toBe(false)
    // Without a start time the question has no answer.
    const noStart = container({ Running: true }, {}, null)
    expect(
      deriveControlState({ ...answers, container: noStart, mounted })
        .configCurrent,
    ).toBeNull()
    expect(
      deriveControlState({
        ...answers,
        container: edited,
        mounted: [{ ...mounted[0], modified: null }],
      }).configCurrent,
    ).toBeNull()
  })

  test("a missing container leaves everything unknown and stopped", () => {
    expect(deriveControlState({ ...answers, container: null })).toEqual({
      running: false,
      healthy: false,
      sameImage: null,
      configHash: null,
      containerHash: null,
      configCurrent: null,
    })
    expect(deriveControlState({ ...answers, container: "{" }).running).toBe(
      false,
    )
  })
})

test.skipIf(process.platform === "win32")(
  "the separate Worker build returns only a pinned image ID",
  () => {
    const root = join(import.meta.dir, "..")
    const temp = mkdtempSync(join(tmpdir(), "ob-worker-build-"))
    try {
      const context = join(root, "images/worker")
      writeFileSync(
        join(temp, "docker"),
        '#!/bin/sh\nprintf "%s\\n" "$@" > "$BUILD_LOG"\necho "$FAKE_IMAGE"\n',
        { mode: 0o755 },
      )
      const log = join(temp, "args")
      const build = (image: string) =>
        Bun.spawnSync(
          [process.execPath, "scripts/build-images.ts", "--worker"],
          {
            cwd: root,
            env: {
              PATH: temp,
              BUILD_LOG: log,
              FAKE_IMAGE: image,
            },
          },
        )
      const image = `sha256:${"a".repeat(64)}`
      const result = build(image)
      expect(result.exitCode).toBe(0)
      expect(result.stdout.toString().trim()).toBe(image)
      expect(readFileSync(log, "utf8").trim().split("\n")).toEqual([
        "build",
        "--platform",
        "linux/amd64",
        "--network",
        "none",
        "--quiet",
        context,
      ])
      expect(build("open-bot-worker:latest").exitCode).toBe(1)
      const bases = readFileSync(join(context, "Dockerfile"), "utf8")
        .split("\n")
        .filter((line) => line.startsWith("FROM "))
      expect(bases).toHaveLength(2)
      for (const base of bases)
        expect(base).toMatch(/@sha256:[0-9a-f]{64}( |$)/)
    } finally {
      rmSync(temp, { recursive: true, force: true })
    }
  },
)
