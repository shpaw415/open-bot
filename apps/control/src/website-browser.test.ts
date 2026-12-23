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
   if(req.url==="/banner")return res.end('<form method=post action="/login" onsubmit="event.preventDefault(); document.getElementById(&quot;login_error&quot;).hidden=false"><p role=alert>Invalid username format</p><input name=email><input type=password></form><div hidden id=login_error>Wrong password.</div>')
   if(req.url==="/unrelated")return res.end('<form method=post action="/login/notice"><input name=email><input type=password></form>')
   if(req.url==="/login/notice")return res.end('<div role=alert>Image failed to load.</div><p>Account unlocked.</p>')
   if(req.url==="/inline")return res.end('<form method=post action="/verify" onsubmit="event.preventDefault();document.getElementById(&quot;badcode&quot;).hidden=false"><input name=code><div role=alert hidden id=badcode>Invalid code</div></form>')
   if(req.url==="/bad")return res.end('<p role="alert">Cookies required</p><form method=post action="/login/error"><input name=email><input type=password name=pass></form>')
   if(req.url==="/login/error")return res.end('<p hidden role=alert>Hidden failure</p><div id=login_error><b>Erreur</b> : mot de passe incorrect pour owner (fake-password).</div><form method=post action="/login"><input name=email><input type=password name=pass></form>')
   if(req.url==="/name")return res.end('<form method=post action="/login/unknown"><input name=username></form>')
   if(req.url==="/login/unknown")return res.end('<p>Account not found.</p>')
   if(req.url==="/verify" && form.get("code")==="111111")return res.end('<form method=post action="/verify"><input name=code aria-invalid=true aria-errormessage=problem><span id=problem>Code 111111 expired.</span></form>')
   if(req.url==="/newsletter")return res.end('<form method=post action="/subscribe"><input name=email></form>')
   if(req.url==="/public")return res.end('<p>Bonjour, visiteur</p><p>help@example.org</p><a>Log out</a>')
   if(req.url==="/start")return res.end('<form method=post action="/login/name"><input name=search><input name=username></form>')
   if(req.url==="/login/name")return res.end('<form method=post action="/login/pass"><input type=password name=pass></form>')
   if(req.url==="/login/pass")return res.end('<p>Approve the login on your phone</p><script>setTimeout(()=>document.body.innerHTML="<a>Log out</a><span class=username>owner</span>",1800)</script>')
   if(req.url==="/blog/wp-admin/profile.php")return res.end('<div id=wp-admin-bar-my-account><a href="/blog/wp-admin/profile.php">Bonjour, Camille</a></div><input type=email name=email>')
   if(req.url==="/unsafe")return res.end('<form method=post action="https://other.example.org/"><input type=password></form>')
   if(req.url==="/login" && form.get("email")==="owner" && form.get("pass")==="fake-password"){
     res.setHeader("Set-Cookie","challenge=1; Secure; HttpOnly; Path=/")
     return res.end('<form method="post" action="/verify"><input name="code" autocomplete="one-time-code"></form>')
   }
   if(req.url==="/verify" && req.headers.cookie==="challenge=1"&&form.get("code")==="123456"){
     res.setHeader("Set-Cookie","account=1; Secure; HttpOnly; Path=/")
     return res.end("Welcome")
   }
   if(req.headers.cookie?.includes("account=1")) return res.end('<button style="position:absolute;left:0;top:0;width:150px;height:100px" onclick="this.innerText=123">Invoices</button><div style="margin-top:120px"><a>Log out</a><span class=username>owner</span></div>')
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
      { action: "navigate", path: "/bad" },
      login,
      { action: "navigate", path: "/name" },
      { action: "username", username: "owner" },
      { action: "navigate", path: "/login" },
      login,
      { action: "code", code: "111111" },
      { action: "code", code: "123456" },
      { action: "review" },
      { action: "confirm" },
      { agent: true, action: "read" },
      { agent: true, action: "click", x: 50, y: 50 },
      { agent: true, action: "navigate", path: "https://other.example.org" },
      { action: "navigate", path: "/newsletter" },
      { action: "username", username: "owner" },
      { action: "navigate", path: "/public" },
      { action: "confirm" },
      {
        action: "open",
        origin: "https://vault.example.org",
        path: "/blog/wp-login.php",
      },
      { action: "review" },
      { action: "confirm" },
      { action: "navigate", path: "/start" },
      { action: "username", username: "owner" },
      login,
      { action: "scroll", dy: 0 },
      { action: "navigate", path: "/unrelated" },
      login,
      { action: "navigate", path: "/banner" },
      login,
      { action: "navigate", path: "/inline" },
      { action: "code", code: "555555" },
      { action: "code", code: "666666" },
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
        "65",
        "node",
        "-e",
        fixture + script,
      ],
      actions.map((a) => JSON.stringify(a)).join("\n") + "\n",
      75000,
    )
    const responses = stdout
      .trim()
      .split("\n")
      .map((s) => JSON.parse(s))
    expect(
      responses.map(
        (r) =>
          r.phase ??
          (r.refused
            ? "refused"
            : r.unavailable
              ? "blocked"
              : (r.confirmed ?? r.text?.split("\n")[0])),
      ),
    ).toEqual([
      "unsupported",
      "refused",
      "credentials",
      "rejected",
      "username",
      "rejected",
      "credentials",
      "code",
      "code",
      "unknown",
      "account",
      true,
      "Invoices",
      "123",
      "blocked",
      "unsupported",
      "refused",
      "unknown",
      false,
      "account",
      "account",
      true,
      "username",
      "password",
      "device",
      "account",
      "credentials",
      "unknown",
      "credentials",
      "rejected",
      "code",
      "code",
      "code",
    ])
    expect(responses[27].siteError).toBeUndefined()
    expect(responses[29].siteError).toBe("Wrong password.")
    expect(responses[31].siteError).toBe("Invalid code")
    expect(responses[32].siteError).toBeUndefined()
    expect(responses[32].repeatedCodeError).toBe("Invalid code")
    expect(responses[2].siteError).toBeUndefined()
    expect(responses[3].siteError).toBe(
      "Erreur : mot de passe incorrect pour ••• (•••).",
    )
    expect(responses[5].siteError).toBe("Account not found.")
    expect(responses[8].siteError).toBe("Code ••• expired.")
    expect(responses[9].siteError).toBeUndefined()
    expect(responses[10].clean).toBe(true)
    expect(responses[20].clean).toBe(true)
    expect(JSON.stringify(responses.slice(12, 15))).not.toMatch(
      /fake-password|123456|account=1|challenge=1|image/,
    )
  },
  85000,
)
