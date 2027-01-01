// Run privately on the agent desktop. The account token stays in the CLI.
const audio = Bun.argv[2] === "--audio"
const path = `/${crypto.randomUUID()}`
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(req) {
    const url = new URL(req.url)
    if (url.host !== `127.0.0.1:${server.port}` || req.method !== "GET")
      return new Response(null, { status: 403 })
    if (url.pathname === `${path}/tab-share.js`)
      return new Response(Bun.file(`${import.meta.dir}/tab-share.js`), {
        headers: {
          "content-type": "text/javascript",
          "cache-control": "no-store",
        },
      })
    if (url.pathname !== `${path}/`) return new Response(null, { status: 404 })
    return new Response(
      `<!doctype html>
      <title>OpenBot private tab receiver</title>
      <style>body{font:18px system-ui;background:#16202b;color:#fff;margin:8%}button{padding:.8em 1.6em;margin-right:1em;font:inherit}</style>
      <h1>Share a Chrome tab${audio ? " with audio" : ""}</h1>
      <button id=start>Start</button><button id=stop>Stop</button><p id=state></p>
      <script type=module>
        import { createTabShare } from "./tab-share.js"
        window.share = createTabShare()
        document.querySelector('#start').onclick = () => share.start({audio:${audio}}).catch(() => {})
        document.querySelector('#stop').onclick = () => share.stop()
        setInterval(() => document.querySelector('#state').textContent = share.state, 250)
      </script>`,
      {
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "referrer-policy": "no-referrer",
          "content-security-policy":
            "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; media-src blob:; frame-ancestors 'none'",
        },
      },
    )
  },
})
console.log(`http://127.0.0.1:${server.port}${path}/`)
export {}
