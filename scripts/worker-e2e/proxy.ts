import { createHash, X509Certificate } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { request as https } from "node:https"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  cookie,
  origin,
} from "../../apps/control/src/workers/listener.test-support"

export const domain = "hosted.test"
const dashboard = new URL(origin).hostname

// Each listener restart gets a new leaf, browser profile and loopback port.
// Nginx supplies every trusted proxy header, including the negotiated SNI.
export async function withEdge<T>(
  run: (edge: ReturnType<typeof edgeClient>) => Promise<T>,
) {
  const dir = mkdtempSync(join(tmpdir(), "ob-e2e-"))
  let proxy: Bun.Subprocess | undefined
  try {
    const cert = join(dir, "tls.crt")
    const result = Bun.spawnSync([
      "openssl",
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-nodes",
      "-days",
      "1",
      "-subj",
      `/CN=*.${domain}`,
      "-addext",
      `subjectAltName=DNS:*.${domain},DNS:${dashboard},IP:127.0.0.1`,
      "-keyout",
      join(dir, "tls.key"),
      "-out",
      cert,
    ])
    if (result.exitCode) throw Error("TLS certificate unavailable")
    const ca = readFileSync(cert, "utf8")
    const socket = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: { data() {} },
    })
    const port = socket.port
    socket.stop(true)
    const panel = Bun.spawnSync([
      process.execPath,
      "--no-env-file",
      "build",
      "apps/web/src/worker-panel.test-entry.tsx",
      "--outdir",
      dir,
      "--entry-naming",
      "panel.[ext]",
      "--production",
      "--minify",
      "--target",
      "browser",
    ])
    if (panel.exitCode) throw Error("Panel build failed")
    writeFileSync(
      join(dir, "index.html"),
      '<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,"><link rel="stylesheet" href="/panel.css"><div id="root"></div><script src="/panel.js"></script>',
    )
    async function start(control: number, site?: number) {
      if (proxy) throw Error("Edge already started")
      const server = (host: string, upstream: number, ui = false) => `
 server {
   listen 127.0.0.1:${port} ssl;
   server_name ${host};
   ssl_certificate tls.crt;
   ssl_certificate_key tls.key;
   ${ui ? "root .; location = / { try_files /index.html =404; } location = /panel.js { default_type application/javascript; } location = /panel.css { default_type text/css; }" : ""}
   location / {
     proxy_pass http://127.0.0.1:${upstream};
     proxy_http_version 1.1;
     proxy_set_header Upgrade $http_upgrade;
     proxy_set_header Connection $connection_upgrade;
     proxy_set_header Host $http_host;
     proxy_set_header X-Original-URI $request_uri;
     proxy_set_header X-Forwarded-Proto $scheme;
     proxy_set_header X-Forwarded-For $remote_addr;
     proxy_set_header X-Site-SNI $ssl_server_name;
   }
 }`
      writeFileSync(
        join(dir, "nginx.conf"),
        `daemon off; master_process off; pid nginx.pid;
 error_log stderr crit;
 events {}
 http {
 log_format status_only '$status';
 map $http_upgrade $is_upgrade { default 0; websocket 1; }
 access_log statuses.log status_only;
 access_log upgrades.log status_only if=$is_upgrade;
 client_body_temp_path body;
 proxy_temp_path proxy;
 fastcgi_temp_path fastcgi;
 uwsgi_temp_path uwsgi;
 scgi_temp_path scgi;
 map $http_upgrade $connection_upgrade { default upgrade; '' close; }
 ${server(dashboard, control, true)}
 ${site ? server("*.hosted.test", site) : ""}
 }`,
      )
      proxy = Bun.spawn(
        ["nginx", "-p", `${dir}/`, "-c", "nginx.conf", "-e", "stderr"],
        { stderr: "ignore", stdout: "ignore" },
      )
      for (let i = 0; i < 100; i++) {
        if (proxy.exitCode !== null) throw Error("Local edge stopped")
        const ready = await client.request("/").catch(() => null)
        if (ready?.status === 200) return
        await Bun.sleep(25)
      }
      throw Error("Local edge not ready")
    }
    // Retain only HTTP status codes. Client close code 1006 alone cannot
    // distinguish a denied handshake from an unrelated transport failure.
    const statuses = (log: string) =>
      readFileSync(join(dir, log), "utf8").split(/\s+/).filter(Boolean)
    const client = edgeClient(ca, port, start, async (expected) => {
      // The WebSocket close event can precede Nginx's access-log write.
      // Wait for evidence, never repeat the handshake or discard a status.
      const deadline = performance.now() + 1000
      for (;;) {
        const denied = statuses("upgrades.log").filter((code) => code !== "101")
        if (denied.length >= expected || performance.now() >= deadline)
          return denied
        await Bun.sleep(10)
      }
    })
    const outcome = await run(client)
    if (statuses("statuses.log").some((code) => code.startsWith("5")))
      throw Error("Unexpected edge server error")
    return outcome
  } finally {
    if (proxy) {
      proxy.kill()
      await proxy.exited
    }
    rmSync(dir, { recursive: true, force: true })
  }
}

type Options = {
  host?: string
  method?: string
  headers?: Record<string, string>
  body?: string
  drop?: boolean
}
function edgeClient(
  ca: string,
  port: number,
  start: (control: number, site?: number) => Promise<void>,
  deniedUpgrades: (expected: number) => Promise<string[]>,
) {
  function request(
    path: string,
    { host = dashboard, method = "GET", headers, body, drop }: Options = {},
  ) {
    return new Promise<Response>((resolve, reject) => {
      const req = https(
        {
          hostname: "127.0.0.1",
          servername: host,
          port,
          path,
          method,
          ca,
          agent: false,
          headers: {
            host,
            ...headers,
            ...(body
              ? { "content-length": String(Buffer.byteLength(body)) }
              : {}),
          },
          signal: AbortSignal.timeout(20000),
        },
        (res) => {
          // Cut the sender off before it can read the receipt. Never count a timeout
          // or a failed upstream as the deliberately lost acknowledgement.
          if (drop) {
            res.destroy()
            if (res.statusCode !== 200)
              return reject(
                Error("Delivery failed before acknowledgement loss"),
              )
            return resolve(Response.error())
          }
          const chunks: Buffer[] = []
          res.on("data", (chunk) => chunks.push(chunk))
          res.on("error", reject)
          res.on("end", () =>
            resolve(
              new Response(Buffer.concat(chunks), {
                status: res.statusCode,
                headers: res.headers as HeadersInit,
              }),
            ),
          )
        },
      )
      req.on("error", reject)
      req.end(body)
    })
  }
  async function browser(input: Record<string, unknown>) {
    const spki = createHash("sha256")
      .update(
        new X509Certificate(ca).publicKey.export({
          type: "spki",
          format: "der",
        }),
      )
      .digest("base64")
    const child = Bun.spawn(["node", join(import.meta.dir, "browser.cjs")], {
      stdin: Buffer.from(
        JSON.stringify({
          ...input,
          spki,
          port,
          origin,
          ...(input.host ? {} : { cookie }),
        }),
      ),
      stdout: "pipe",
      stderr: "pipe",
      timeout: 90000,
    })
    const [code, out, err] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    if (code !== 0)
      throw Error(
        err.match(/^Worker panel failed at [a-z -]+$/im)?.[0] ??
          "Browser failed",
      )
    const result = JSON.parse(out)
    if (
      err.includes(cookie) ||
      err.includes(String(input.session ?? cookie)) ||
      (result.secret && err.includes(result.secret))
    )
      throw Error("Browser emitted credential material")
    return result
  }
  return { ca, port, start, request, browser, deniedUpgrades }
}
export type Edge = ReturnType<typeof edgeClient>
