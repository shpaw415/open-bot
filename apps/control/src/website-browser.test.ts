import { beforeEach, afterEach, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { opencodeImage } from "./env"
import { docker } from "./shell"
import { websitePipe } from "./website-browser"

// Exercise the legacy driver explicitly. Network and private viewer
// suites cover the default protected path.
const priorMode = process.env.OPEN_BOT_PRIVATE_LOGIN
beforeEach(() => {
  process.env.OPEN_BOT_PRIVATE_LOGIN = "0"
})
afterEach(() => {
  if (priorMode === undefined) delete process.env.OPEN_BOT_PRIVATE_LOGIN
  else process.env.OPEN_BOT_PRIVATE_LOGIN = priorMode
})

function localTls() {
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
  return { fixture, script }
}

test.skipIf(process.env.TEST_LOGIN_DOCKER !== "1")(
  "private Chrome signs into a local TLS fixture with MFA, closes login, reads and acts on the account",
  async () => {
    // This container has no network. Replace only the transport and use a
    // fresh test certificate pinned to this fixture in the test Chrome process.
    const { fixture, script } = localTls()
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

test.skipIf(process.env.TEST_LOGIN_DOCKER !== "1")(
  "ordinary Chrome waits for delayed fields, rejects replaced inputs and blocks unapproved providers",
  async () => {
    const { isolatedLogin } = await import("./website-discovery-fixture")
    const driver = isolatedLogin(false)
    const discover = (path: string) =>
      driver.run({
        action: "discover",
        origin: "https://business.example.org",
        path,
      })
    try {
      const entry = await discover("/local")
      expect(entry.entries?.map((e) => e.label)).toEqual(["sign_in"])
      const form = await driver.run({
        action: "enter",
        handle: entry.entries?.[0].handle,
      })
      expect(form.phase).toBe("credentials")
      expect((await driver.run({ action: "verify" })).identifier).toBe("email")
      expect((await discover("/change")).phase).toBe("credentials")
      await Bun.sleep(1650)
      expect((await driver.run({ action: "verify" })).unavailable).toBe(true)
      expect((await discover("/replace")).phase).toBe("credentials")
      expect(
        (
          await driver.run({
            action: "login",
            username: "owner",
            password: "fixture",
          })
        ).refused,
      ).toBe(true)
      const unknown = await discover("/popup")
      expect(unknown.phase).toBe("unsupported")
      expect(unknown.entries).toEqual([])
    } finally {
      driver.close()
    }
  },
  45000,
)

test("a late or mismatched Chrome reply closes the pipe and fences queued commands", async () => {
  const child = spawn(
    "node",
    [
      "-e",
      `
    const lines=require("node:readline").createInterface({input:process.stdin})
    lines.on("line",line=>{
      const {requestId}=JSON.parse(line)
      if(requestId===1)console.log(JSON.stringify({requestId,phase:"username"}))
      else console.log(JSON.stringify({requestId:1,phase:"credentials"}))
    })
  `,
    ],
    { stdio: ["pipe", "pipe", "ignore"] },
  )
  let stops = 0
  const driver = websitePipe(child, () => {
    stops++
    child.kill()
  })
  try {
    const outcomes = await Promise.allSettled(
      ["discover", "verify", "read"].map((action) => driver.run({ action })),
    )
    expect(outcomes[0]).toMatchObject({
      status: "fulfilled",
      value: { phase: "username" },
    })
    expect(outcomes[1].status).toBe("rejected")
    expect(outcomes[2].status).toBe("rejected")
    expect(driver.closed?.()).toBe(true)
    expect(stops).toBe(1)
  } finally {
    driver.close()
  }
})

// Real disposable Chrome and a synthetic origin. No listening socket,
// CDP endpoint, web mock or browser credentials outside the test container.
function privateFixture() {
  const { fixture, script } = localTls()
  // Exercise the Unix socket CONNECT path without a route to the internet.
  // Abort if the browser tries to use its legacy direct transport.
  const proxy = readFileSync(
    join(import.meta.dir, "website-egress.cjs"),
    "utf8",
  )
    .replace("await resolve4(host)", '["127.0.0.1"]')
    .replace("!ips.every(publicAddress)", 'ips[0] !== "127.0.0.1"')
    .replace("connect(443,", "connect(8443,")
  const source = fixture.replace(
    'if(req.url==="/banner")',
    `const loginForm='<form method=post action="/login/private"><input name=email><input name=pass type=password><button>Sign in</button></form>'
    const account='<a>Log out</a><span class=username>Example owner</span>'
    if(req.url==="/manual")return res.end(loginForm)
    if(req.url==="/challenge")return res.end('<form method=post action="/verify" id=verify><input name=otp autocomplete=one-time-code oninput="document.querySelector(&quot;#token&quot;).value+=1"><button>Verify</button></form><input form=verify id=token name=challenge type=hidden value="hidden-token">')
    if(req.url==="/replace-token")return res.end(loginForm.replace("<form",'<form oninput="const h=document.querySelector(&quot;#token&quot;);h.replaceWith(h.cloneNode(true))"').replace("</form>",'<input id=token type=hidden name=challenge value="hidden-token"></form>'))
    if(req.url==="/welcome")return res.end(loginForm.replace("login/private","login/welcome"))
    if(req.url==="/login/welcome" && form.get("pass")==="private-test"){
      res.setHeader("Set-Cookie",["__Host-account=welcome; Path=/; Secure; HttpOnly","other=ignore; Secure; Path=/"])
      return res.end('<p>Welcome</p><script>localStorage.draft="private-test"</script>')
    }
    if(req.url==="/echo")return res.end("private-test")
    if(req.url==="/landing" || req.url==="/mismatch" || req.url==="/ambiguous-landing" || req.url==="/ambiguous-proof"){
      res.setHeader("Set-Cookie","__Host-account="+req.url.slice(1)+"; Path=/; Secure; HttpOnly")
      return res.end(req.url==="/landing"?"Welcome":account+(req.url==="/ambiguous-landing"?'<span class=username>Second owner</span>':""))
    }
    if(req.url==="/"){
      const cookie=req.headers.cookie
      if(cookie==="__Host-account=welcome")return res.end(account+'<script>document.body.append(localStorage.draft?"old profile":"fresh profile")</script>')
      if(cookie==="__Host-account=mismatch")return res.end(account.replace("Example owner","Different owner"))
      if(cookie==="__Host-account=ambiguous-proof")return res.end(account+'<span class=username>Other owner</span>')
      if(cookie==="__Host-account=ambiguous-landing")return res.end(account)
      return res.end(loginForm)
    }
    if(req.url==="/ambiguous"){
      res.setHeader("Set-Cookie",["__Host-first=1; Secure; HttpOnly; Path=/","__Host-second=2; Secure; HttpOnly; Path=/"])
      return res.end(account)
    }
    if(req.url==="/login/private"){
      if(form.get("pass")!=="private-test"||form.get("email")!=="person")return res.end('<div id=login_error>Wrong password.</div>'+loginForm)
      res.setHeader("Set-Cookie",["__Host-account=ok; Path=/; Secure; HttpOnly", "other=ignore; Secure; Path=/"])
      res.writeHead(303,{ Location:"/account" })
      return res.end()
    }
    if(req.url==="/account")return res.end(req.headers.cookie?.includes("__Host-account=ok")?account+"<p>"+(req.headers.cookie?.includes("other=")?"old profile":"fresh profile")+"</p>":"Visitor")
    if(req.url==="/locked")return res.end(loginForm+'<div role=alert hidden>Too many attempts.</div><script>document.querySelector("input").oninput=()=>document.querySelector("div").hidden=false</script>')
    if(req.url==="/swap")return res.end(loginForm+'<script>document.querySelector("input").oninput=()=>document.querySelector("form").replaceWith(document.querySelector("form").cloneNode(true))</script>')
    if(req.url==="/stale")return res.end('<div role=alert>Incorrect password.</div>'+loginForm.replace("method","onsubmit=event.preventDefault() method"))
    if(req.url==="/banner")`,
  )
  const child = spawn(
    "docker",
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
      "--tmpfs",
      "/run/ob-egress:rw,nosuid,nodev,size=4m,mode=1777",
      "-e",
      "OB_WEBSITE_HOST=vault.example.org",
      "-e",
      "OB_WEBSITE_PROXY=/run/ob-egress/proxy.sock",
      "--entrypoint",
      "timeout",
      opencodeImage,
      "65",
      "node",
      "-e",
      source +
        "\n{\n" +
        proxy +
        "\n}\n" +
        script.replace(
          "const addresses =",
          "process.exit(1); const addresses =",
        ),
    ],
    { stdio: ["pipe", "pipe", "ignore"] },
  )
  const client = websitePipe(child, () => child.stdin.end())
  return {
    close: () => client.close(),
    open: (path: string) =>
      client.run({
        action: "discover",
        privateLogin: true,
        origin: "https://vault.example.org",
        path,
      }),
    run: client.run,
    input: (
      manual: boolean,
      generation: string | undefined,
      event: Record<string, unknown>,
    ) => client.run({ action: "input", manual, generation, event }),
  }
}

test.skipIf(process.env.TEST_LOGIN_DOCKER !== "1")(
  "private exit refuses to transfer ambiguous session cookies",
  async () => {
    const d = privateFixture()
    try {
      expect((await d.open("/ambiguous")).phase).toBe("account")
      expect((await d.run({ action: "review" })).refused).toBe(true)
      expect((await d.run({ action: "manualReview" })).refused).toBe(true)
      expect((await d.run({ action: "confirm" })).confirmed).toBe(false)
      expect(
        (await d.run({ action: "read", agent: true })).text,
      ).toBeUndefined()
    } finally {
      d.close()
    }
  },
  20000,
)

test.skipIf(process.env.TEST_LOGIN_DOCKER !== "1")(
  "the offline login editor returns only the declared fields once and never echoes input or stale errors",
  async () => {
    const d = privateFixture()
    try {
      const first = await d.open("/manual")
      expect(first.phase).toBe("credentials")
      expect(first.manualSafe).toBeUndefined()
      const editor = await d.run({
        action: "editor",
        stage: "credentials",
        en: true,
      })
      expect(editor.controls).toMatchObject([
        { role: "username", focused: true },
        { role: "password", focused: false },
      ])
      const edited = await d.input(false, editor.generation, {
        type: "paste",
        text: "person",
      })
      const tab = await d.input(false, edited.generation, {
        type: "key",
        key: "Tab",
      })
      expect(tab.generation).not.toBe(editor.generation)
      expect(
        (
          await d.input(false, edited.generation, {
            type: "paste",
            text: "wrong-field",
          })
        ).refused,
      ).toBe(true)
      const password = await d.input(false, tab.generation, {
        type: "paste",
        text: "private-test",
      })
      expect(JSON.stringify(password.controls)).not.toContain("private-test")
      expect(password.editorValues).toBeUndefined()
      const commit = { action: "commitEditor", generation: password.generation }
      expect((await d.run(commit)).editorValues).toEqual({
        username: "person",
        password: "private-test",
      })
      expect((await d.run(commit)).refused).toBe(true)
      expect((await d.run({ action: "verify" })).phase).toBe("credentials")
      const corrected = await d.run({
        action: "editor",
        stage: "credentials",
        focus: "password",
        username: 'person"><input name=code>',
        en: true,
      })
      expect(corrected.controls).toMatchObject([
        { role: "username", focused: false },
        { role: "password", focused: true },
      ])
      expect(
        (
          await d.run({
            action: "commitEditor",
            generation: corrected.generation,
          })
        ).editorValues,
      ).toEqual({
        username: 'person"><input name=code>',
        password: "",
      })
      const fresh = await d.run({
        action: "editor",
        stage: "credentials",
        en: false,
      })
      await d.input(false, fresh.generation, { type: "key", key: "q" })
      await d.run({ action: "discardEditor" })
      expect(
        (await d.run({ action: "commitEditor", generation: fresh.generation }))
          .refused,
      ).toBe(true)
      const login = { action: "login", username: "person", password: "wrong" }
      const rejected = await d.run(login)
      expect(rejected.phase).toBe("rejected")
      expect(rejected.reason).toBe("password")
      expect(rejected.siteError).toBeUndefined()
      await d.open("/stale")
      const delayed = await d.run(login)
      expect(delayed.phase).toBe("credentials")
      expect(delayed.reason).toBeUndefined()
      await d.open("/login")
      expect(
        (
          await d.run({
            action: "login",
            username: "owner",
            password: "fake-password",
          })
        ).phase,
      ).toBe("code")
      const code = await d.run({ action: "editor", stage: "code", en: true })
      const paste = await d.input(false, code.generation, {
        type: "paste",
        text: "111111",
      })
      expect(
        (await d.run({ action: "commitEditor", generation: paste.generation }))
          .editorValues,
      ).toEqual({ code: "111111" })
      const challenge = await d.run({ action: "code", code: "111111" })
      expect(challenge.reason).toBe("expired_code")
      expect(challenge.siteError).toBeUndefined()
    } finally {
      d.close()
    }
  },
  45000,
)

test.skipIf(process.env.TEST_LOGIN_DOCKER !== "1")(
  "manual login isolates service authority, checks the same account again and cannot return editor secrets",
  async () => {
    const d = privateFixture()
    try {
      await d.open("/manual")
      const frame = await d.run({ action: "frame", manual: true })
      expect(frame.generation).toBeTruthy()
      expect(
        (await d.run({ action: "commitEditor", generation: frame.generation }))
          .refused,
      ).toBe(true)
      expect((await d.run({ action: "manualReview" })).refused).toBe(true)
      const username = await d.input(true, frame.generation, {
        type: "key",
        key: "Tab",
      })
      const entered = await d.input(true, username.generation, {
        type: "paste",
        text: "person",
      })
      const password = await d.input(true, entered.generation, {
        type: "key",
        key: "Tab",
      })
      const filled = await d.input(true, password.generation, {
        type: "paste",
        text: "private-test",
      })
      expect(filled.controls).toMatchObject([
        { role: "username" },
        { role: "password", focused: true },
        { role: "button" },
      ])
      await d.input(true, filled.generation, { type: "key", key: "Enter" })
      const proof = await d.run({ action: "manualReview" })
      expect(proof).toMatchObject({
        clean: true,
        phase: "account",
        identity: "Example owner",
      })
      expect(proof.editorValues).toBeUndefined()
      expect((await d.run({ action: "confirm" })).confirmed).toBe(true)
      const agent = await d.run({ action: "read", agent: true })
      expect(agent.text).toContain("fresh profile")
      expect(JSON.stringify(agent)).not.toMatch(
        /private-test|__Host-|old profile|image/,
      )
      expect(
        (await d.run({ action: "frame", manual: true })).image,
      ).toBeUndefined()
    } finally {
      d.close()
    }
  },
  45000,
)

test.skipIf(process.env.TEST_LOGIN_DOCKER !== "1")(
  "manual fields and provider stops fence stale input even without a guided submission",
  async () => {
    const d = privateFixture()
    try {
      await d.open("/swap")
      const first = await d.run({ action: "frame", manual: true })
      const focused = await d.input(true, first.generation, {
        type: "key",
        key: "Tab",
      })
      const swapped = await d.input(true, focused.generation, {
        type: "key",
        key: "x",
      })
      expect(swapped.generation).not.toBe(focused.generation)
      expect(
        (await d.input(true, focused.generation, { type: "key", key: "Enter" }))
          .refused,
      ).toBe(true)
      await d.open("/locked")
      const second = await d.run({ action: "frame", manual: true })
      const target = await d.input(true, second.generation, {
        type: "key",
        key: "Tab",
      })
      const blocked = await d.input(true, target.generation, {
        type: "key",
        key: "x",
      })
      expect(blocked.reason).toBe("limited")
      expect(blocked.image).toBeUndefined()
      expect(
        (
          await d.input(true, target.generation, {
            type: "paste",
            text: "blocked",
          })
        ).reason,
      ).toBe("limited")
      expect((await d.run({ action: "manualReview" })).refused).toBe(true)
    } finally {
      d.close()
    }
  },
  45000,
)

for (const action of ["review", "manualReview"]) {
  test.skipIf(process.env.TEST_LOGIN_DOCKER !== "1")(
    action + " can prove a plain landing without transferring login state",
    async () => {
      const d = privateFixture()
      try {
        await d.open("/welcome")
        const response = await d.run({
          action: "login",
          username: "person",
          password: "private-test",
        })
        expect(response.phase).toBe("unknown")
        expect(response.clean).toBe(false)
        const proof = await d.run({ action })
        expect(proof).toMatchObject({
          clean: true,
          phase: "account",
          identity: "Example owner",
        })
        expect((await d.run({ action: "confirm" })).confirmed).toBe(true)
        const agent = await d.run({ action: "read", agent: true })
        expect(agent.text).toContain("fresh profile")
        expect(JSON.stringify(agent)).not.toMatch(
          /private-test|__Host-|old profile|image/,
        )
        expect(
          (await d.run({ action: "navigate", path: "/echo", agent: true }))
            .text,
        ).toBeUndefined()
      } finally {
        d.close()
      }
    },
    20000,
  )
}

test.skipIf(process.env.TEST_LOGIN_DOCKER !== "1")(
  "private review refuses inconclusive, ambiguous and mismatched accounts and restores the original tab",
  async () => {
    const d = privateFixture()
    try {
      await d.open("/manual")
      for (const [path, action, phase] of [
        ["/landing", "review", "unknown"],
        ["/mismatch", "manualReview", "account"],
        ["/ambiguous-landing", "review", "unknown"],
        ["/ambiguous-proof", "review", "account"],
      ] as const) {
        expect((await d.run({ action: "navigate", path })).phase).toBe(phase)
        const failed = await d.run({ action })
        expect(failed.refused).toBe(true)
        expect(failed.reason).toBe(path === "/landing" ? undefined : "changed")
        expect(failed.image).toBeUndefined()
        expect(failed.identity).toBeUndefined()
        expect((await d.run({ action: "confirm" })).confirmed).toBe(false)
        expect(
          (await d.run({ action: "read", agent: true })).text,
        ).toBeUndefined()
        const original = await d.run({ action: "frame", manual: true })
        expect(original.phase).toBe(phase)
        expect(original.image).toBeTruthy()
      }
    } finally {
      d.close()
    }
  },
  30000,
)

test.skipIf(process.env.TEST_LOGIN_DOCKER !== "1")(
  "private challenges invalidate prior manual and guided input on hidden token value or node change",
  async () => {
    const d = privateFixture()
    try {
      await d.open("/challenge")
      const frame = await d.run({ action: "frame", manual: true })
      expect(frame.phase).toBe("code")
      expect(JSON.stringify(frame)).not.toContain("hidden-token")
      const ready = await d.input(true, frame.generation, {
        type: "key",
        key: "Tab",
      })
      const next = await d.input(true, ready.generation, {
        type: "key",
        key: "1",
      })
      expect(next.generation).not.toBe(ready.generation)
      expect(
        (await d.input(true, ready.generation, { type: "key", key: "Enter" }))
          .refused,
      ).toBe(true)
      expect((await d.run({ action: "code", code: "111111" })).refused).toBe(
        true,
      )
      await d.open("/challenge")
      const editor = await d.run({ action: "editor", stage: "code", en: true })
      const draft = await d.input(false, editor.generation, {
        type: "paste",
        text: "111111",
      })
      await d.open("/challenge")
      const stale = await d.run({
        action: "commitEditor",
        generation: draft.generation,
      })
      expect(stale.reason).toBe("changed")
      expect(stale.editorValues).toBeUndefined()
      const page = await d.open("/replace-token")
      expect(page.phase).toBe("credentials")
      expect(
        (
          await d.run({
            action: "login",
            username: "person",
            password: "private-test",
          })
        ).refused,
      ).toBe(true)
      expect((await d.run({ action: "confirm" })).confirmed).toBe(false)
    } finally {
      d.close()
    }
  },
  20000,
)
