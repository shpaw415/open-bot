import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { opencodeImage } from "./env"
import { docker } from "./shell"

test.skipIf(process.env.TEST_LOGIN_DOCKER !== "1")(
  "private Chrome signs into a local TLS fixture with MFA, closes login, reads and acts on the account",
  async () => {
    // This container has no network. Replace only the transport and use a
    // fresh test certificate pinned to this fixture in the test Chrome process.
    const fixture = String.raw`
const {execFileSync}=require("node:child_process")
const {readFileSync}=require("node:fs")
const {createHash,X509Certificate}=require("node:crypto")
execFileSync("openssl",["req","-x509","-newkey","rsa:2048","-nodes","-days","1","-subj","/CN=vault.example.org","-keyout","/tmp/key","-out","/tmp/cert"],{stdio:"ignore"})
const cert=readFileSync("/tmp/cert")
const pin=createHash("sha256").update(new X509Certificate(cert).publicKey.export({type:"spki",format:"der"})).digest("base64")
require("node:https").createServer({cert,key:readFileSync("/tmp/key")},(req,res)=>{
 let raw=""
 req.on("data",d=>raw+=d)
 req.on("end",()=>{
   res.setHeader("Content-Type","text/html")
   const form=new URLSearchParams(raw)
   if(req.url==="/unsafe")return res.end('<form method=post action="https://other.example.org/"><input type=password></form>')
   if(req.url==="/login" && form.get("email")==="owner" && form.get("pass")==="fake-password"){
     res.setHeader("Set-Cookie","challenge=1; Secure; HttpOnly; Path=/")
     return res.end('<form method="post" action="/verify"><input name="code" autocomplete="one-time-code"></form>')
   }
   if(req.url==="/verify" && req.headers.cookie==="challenge=1"&&form.get("code")==="123456"){
     res.setHeader("Set-Cookie","account=1; Secure; HttpOnly; Path=/")
     return res.end("Welcome")
   }
   if(req.headers.cookie?.includes("account=1")) return res.end('<button style="position:absolute;left:0;top:0;width:150px;height:100px" onclick="this.innerText=123">Invoices</button>')
   res.end('<form method=post action="/login"><input name=email><input type=password name=pass></form>')
 })
}).listen(8443,"127.0.0.1")
function publicAddress(){return false}
`
    const script = readFileSync(
      join(import.meta.dir, "website-chrome.cjs"),
      "utf8",
    )
      .replace(
        "const addresses = await resolve4(match[1])",
        'const addresses = match[1]==="vault.example.org"?["127.0.0.1"]:[]',
      )
      .replace("!addresses.every(publicAddress)", 'addresses[0]!=="127.0.0.1"')
      .replace("connect(443,", "connect(8443,")
      .replace(
        '"--headless=new"',
        '"--ignore-certificate-errors-spki-list="+pin,"--headless=new"',
      )
    const login = {
      action: "login",
      username: "owner",
      password: "fake-password",
    }
    const actions = [
      { action: "open", origin: "https://vault.example.org", path: "/unsafe" },
      login,
      { action: "navigate", path: "/login" },
      login,
      { action: "code", code: "123456" },
      { action: "review" },
      { agent: true, action: "read" },
      { agent: true, action: "click", x: 50, y: 50 },
      { agent: true, action: "navigate", path: "https://other.example.org" },
    ]
    const stdout = await docker(
      [
        "run",
        "--rm",
        "-i",
        "--network",
        "none",
        "--user",
        "agent",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges",
        "--security-opt",
        "seccomp=unconfined",
        "--read-only",
        "--tmpfs",
        "/tmp:rw,nosuid,nodev,size=384m",
        "-e",
        "HOME=/tmp",
        "--entrypoint",
        "timeout",
        opencodeImage,
        "35",
        "node",
        "-e",
        fixture + script,
      ],
      actions.map((a) => JSON.stringify(a)).join("\n") + "\n",
      40000,
    )
    const responses = stdout
      .trim()
      .split("\n")
      .map((s) => JSON.parse(s))
    expect(
      responses.map((r) =>
        r.refused
          ? "refused"
          : r.unavailable
            ? "blocked"
            : r.image
              ? "private"
              : r.text,
      ),
    ).toEqual([
      "private",
      "refused",
      "private",
      "private",
      "private",
      "private",
      "Invoices",
      "123",
      "blocked",
    ])
    expect(JSON.stringify(responses.slice(6))).not.toMatch(
      /fake-password|123456|account=1|challenge=1|image/,
    )
  },
  45000,
)
