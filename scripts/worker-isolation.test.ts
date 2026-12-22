// Disposable loopback TLS boundary. No host proxy configuration, real
// accounts or operator credentials. Keep all request data out of logs.
import { expect, spyOn, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { siteRuntime } from "../apps/control/src/sites/runtime"
import {
  image,
  input,
  required,
} from "../apps/control/src/workers/fixtures.test-support"
import {
  cookie,
  harness,
  management,
  origin,
  path,
  ref,
} from "../apps/control/src/workers/listener.test-support"
import { digest } from "../apps/control/src/workers/placement"
import { checkWorkerImage } from "../apps/control/src/workers/runner"
import { runners } from "./worker-metrics"

async function withProxy(
  upstream: number,
  run: (
    post: (
      route: string,
      body: unknown,
      headers: Record<string, string>,
    ) => Promise<Response>,
  ) => Promise<void>,
) {
  const dir = mkdtempSync(join(tmpdir(), "ob-tls-"))
  let proxy: Bun.Subprocess | undefined
  try {
    const cert = join(dir, "tls.crt")
    const result = Bun.spawnSync(
      [
        "openssl",
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-days",
        "1",
        "-subj",
        "/CN=pilot.example.test",
        "-addext",
        "subjectAltName=DNS:pilot.example.test,IP:127.0.0.1",
        "-keyout",
        join(dir, "tls.key"),
        "-out",
        cert,
      ],
      { stderr: "ignore" },
    )
    expect(result.exitCode).toBe(0)
    const ca = readFileSync(cert, "utf8")
    const socket = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: { data() {} },
    })
    const port = socket.port
    socket.stop(true)
    writeFileSync(
      join(dir, "nginx.conf"),
      `
      daemon off;
      master_process off;
      pid nginx.pid;
      error_log stderr crit;
      events {}
      http {
        access_log off;
        client_body_temp_path body;
        proxy_temp_path proxy;
        fastcgi_temp_path fastcgi;
        uwsgi_temp_path uwsgi;
        scgi_temp_path scgi;
        server {
          listen 127.0.0.1:${port} ssl;
          server_name pilot.example.test;
          ssl_certificate tls.crt;
          ssl_certificate_key tls.key;
          location / {
            proxy_pass http://127.0.0.1:${upstream};
            proxy_set_header Host $http_host;
            proxy_set_header X-Forwarded-Proto $scheme;
            proxy_set_header X-Original-URI $request_uri;
            proxy_set_header X-Forwarded-For $remote_addr;
          }
        }
      }`,
    )
    proxy = Bun.spawn(
      ["nginx", "-p", `${dir}/`, "-c", "nginx.conf", "-e", "stderr"],
      { stdout: "ignore", stderr: "inherit" },
    )
    const base = `https://127.0.0.1:${port}`
    const post = (
      route: string,
      body: unknown,
      headers: Record<string, string>,
    ) =>
      fetch(base + route, {
        tls: { ca },
        method: "POST",
        redirect: "manual",
        signal: AbortSignal.timeout(15000),
        headers: {
          host: "pilot.example.test",
          "content-type": "application/json",
          "x-original-uri": "/wrong",
          "x-forwarded-proto": "http",
          ...headers,
        },
        body: JSON.stringify(body),
      })
    for (let i = 0; i < 100; i++) {
      if (proxy.exitCode !== null) throw Error("Nginx exited")
      const response = await post(path, {}, {}).catch(() => null)
      if (response) {
        expect(response.headers.get("server")).toContain("nginx")
        expect(response.status).toBe(404)
        await response.body?.cancel()
        await run(post)
        return
      }
      await Bun.sleep(25)
    }
    throw Error("TLS proxy unavailable")
  } finally {
    if (proxy) {
      proxy.kill()
      await proxy.exited
    }
    rmSync(dir, { recursive: true, force: true })
  }
}

test.skipIf(process.env.TEST_WORKER_ISOLATION !== "1")(
  "TLS proxy preserves the route, revocation fences late results and a second owner stays available",
  async () => {
    await checkWorkerImage(image)
    const h = harness()
    const instance = crypto.randomUUID()
    const site = {
      site: crypto.randomUUID(),
      build: crypto.randomUUID(),
      owner: "bob",
      digest: digest("build"),
      public: false,
      source: "export default () => ({ok:true})",
      entry: "./worker.js",
    }
    const sites = siteRuntime(instance, image, [site])
    const call = () =>
      sites.invoke(
        site,
        { handler: "check", body: "", data: "" },
        AbortSignal.timeout(10000),
        () => {},
      )
    try {
      const initial = await h.activate()
      const { secret } = await h.run({ op: "rotate", target: ref(initial) })
      const current = await h.intake(),
        target = ref(current),
        provider = required(current.route?.providers[0])
      await h.run({ op: "bind", target, provider })
      const grant = required((await h.intake()).route?.grant).id
      await h.run({ op: "share", target, provider, grant })
      await withProxy(required(h.port), async (post) => {
        const send = (id: string, route = path, extra = {}) =>
          post(route, input, {
            "x-open-bot-worker-secret": secret,
            "x-open-bot-event-id": id,
            ...extra,
          })
        expect(
          (await send("wrong", path, { host: "wrong.example.test" })).status,
        ).toBe(404)
        expect((await send("wrong", `${path}?x=1`)).status).toBe(404)
        expect((await send("wrong", path, { cookie })).status).toBe(404)
        expect(runners(h.instance)).toHaveLength(0)
        const [success, peer] = await Promise.all([send("first"), call()])
        expect(success.status).toBe(200)
        const { receipt } = await success.json()
        expect(receipt).toMatch(/^[a-f0-9]{64}$/)
        expect(peer).toEqual({ ok: true })
        const original = h.service.dispatch.bind(h.service)
        const ready = Promise.withResolvers<void>(),
          release = Promise.withResolvers<void>()
        const dispatch = spyOn(h.service, "dispatch").mockImplementation(
          async (...args) => {
            const result = await original(...args)
            if (args[0].plugin === provider.plugin) {
              ready.resolve()
              await release.promise
            }
            return result
          },
        )
        try {
          const late = send("pending")
          await Promise.race([
            ready.promise,
            late.then(() => {
              throw Error("Order finished before revocation")
            }),
          ])
          const [revoked, other] = await Promise.all([
            post(
              management,
              { confirmed: true, action: { op: "revoke", target, grant } },
              { cookie, origin },
            ),
            call(),
          ])
          expect(revoked.status).toBe(200)
          expect(other).toEqual({ ok: true })
          release.resolve()
          expect((await late).status).toBe(503)
          expect((await send("revoked")).status).toBe(503)
        } finally {
          release.resolve()
          dispatch.mockRestore()
        }
        await h.run({ op: "bind", target, provider })
        const next = required((await h.intake()).route?.grant).id
        const view = await h.run({ op: "receipts", target, grant: next })
        expect(view.deliveries).toEqual([{ receipt, at: expect.any(Number) }])
      })
    } finally {
      await Promise.all([sites.shutdown(), h.cleanup()])
    }
    expect([...runners(instance), ...runners(h.instance)]).toHaveLength(0)
    console.log("Worker TLS isolation verified")
  },
  60000,
)
