// Disposable network sidecar. Only a private Unix socket is shared with the
// networkless browser. Control supplies a single canonical website hostname.
const { createServer } = require("node:http")
const { connect } = require("node:net")
const { resolve4 } = require("node:dns/promises")
const { chmodSync } = require("node:fs")
const socketPath = "/run/ob-egress/proxy.sock"
const host = process.env.OB_WEBSITE_HOST
if (!host || !/^[a-z0-9.-]+$/.test(host)) process.exit(1)
const proxy = createServer({ maxHeaderSize: 2048 }, (_, res) =>
  res.writeHead(403).end(),
)
proxy.maxConnections = 48
proxy.on("connect", async (req, client, head) => {
  client.on("error", () => client.destroy())
  try {
    if (req.url !== host + ":443" || req.headers.host !== req.url) throw Error()
    const ips = await resolve4(host)
    if (!ips.length || !ips.every(publicAddress) || client.destroyed)
      throw Error()
    const remote = connect(443, ips[0], () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n")
      remote.write(head)
      client.pipe(remote).pipe(client)
    })
    remote.setTimeout(60000, () => remote.destroy())
    remote.on("error", () => remote.destroy())
    remote.on("close", () => client.destroy())
    client.on("close", () => remote.destroy())
  } catch {
    client.destroy()
  }
})
proxy.listen(socketPath, () => chmodSync(socketPath, 0o666))
