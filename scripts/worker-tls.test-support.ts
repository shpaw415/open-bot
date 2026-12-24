import { expect } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { path } from "../apps/control/src/workers/listener.test-support"

export async function withProxy(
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
