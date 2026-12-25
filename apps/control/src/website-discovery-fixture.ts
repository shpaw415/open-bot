// Test-only two-host pilot. No route, test CA or fixture network in the live driver.
import { spawn } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { opencodeImage } from "./env"
import { websitePipe } from "./website-browser"

export function isolatedLogin(pilot = true) {
  const fixture = String.raw`
const {execFileSync}=require("node:child_process")
const {readFileSync}=require("node:fs")
const {createHash,X509Certificate}=require("node:crypto")
execFileSync("openssl",["req","-x509","-newkey","rsa:2048","-nodes","-days","1","-subj","/CN=vault.example.org","-keyout","/tmp/key","-out","/tmp/cert"],{stdio:"ignore"})
const cert=readFileSync("/tmp/cert")
const pin=createHash("sha256").update(new X509Certificate(cert).publicKey.export({type:"spki",format:"der"})).digest("base64")

const routeSpec={service:"https://business.example.org",provider:"https://vault.example.org",entry:"/login",posts:["/login","/verify"],callback:"/callback",cookie:"__Host-business",review:"/account"}
let visits=0, passwords=0, codes=0, after=0
const stateToken="abcdefghijklmnop"
require("node:https").createServer({cert,key:readFileSync("/tmp/key")},(req,res)=>{
 let raw=""
 req.on("data",d=>raw+=d)
 req.on("end",()=>{
   res.setHeader("Content-Type","text/html")
   const form=new URLSearchParams(raw)
   const dest=new URL(req.url,"https://"+req.headers.host)
   if(dest.origin===routeSpec.service){
     if(dest.pathname==="/local")return res.end('<button onclick="setTimeout(()=>document.getElementById(&quot;delayed&quot;).hidden=false,700);this.hidden=true">Se connecter</button><form hidden id=delayed method=post action="/login"><label>Courriel<input name=email></label><input type=password><button>Connexion</button></form>')
     if(dest.pathname==="/replace")return res.end('<form method=post action="/login"><input name=email oninput="this.form.lastChild.replaceWith(this.form.lastChild.cloneNode())"><input type=password></form>')
     if(dest.pathname==="/change")return res.end('<form method=post action="/login"><input name=email><input type=password></form><script>setTimeout(()=>document.querySelector("form").replaceWith(document.querySelector("form").cloneNode(true)),1500)</script>')
     if(dest.pathname==="/callback"){
       if(dest.searchParams.get("state")!==stateToken || passwords!==1 || codes!==1) return res.end("Invalid")
       res.setHeader("Set-Cookie","__Host-business=ok; Path=/; Secure; HttpOnly")
       return res.end("Returning")
     }
     if(dest.pathname==="/account"){
       if(req.headers.cookie!=="__Host-business=ok"||visits!==1||after) return res.end("Wrong authority")
       return res.end('<a>Log out</a><span class=username>Business owner</span><img src="https://vault.example.org/forbidden">')
     }
     return res.end('<a '+(req.url==="/popup"?'target="_blank" rel="opener"':'')+' href="https://vault.example.org/login?state='+stateToken+'">Continue with Facebook</a>')
   }
   if(dest.pathname==="/forbidden"){after++;return res.end("forbidden")}
   if(req.method==="GET" && dest.pathname==="/login"){
     visits++
     res.setHeader("Set-Cookie","__Host-private=private; Path=/; Secure; HttpOnly")
     return res.end('<form action="/login" method=post><div id=first><label>Email or phone<input name=identifier oninput="setTimeout(()=>document.getElementById(&quot;next&quot;).disabled=false,200)"></label><button type=button disabled id=next onclick="this.parentNode.hidden=true;document.getElementById(&quot;second&quot;).hidden=false">Next</button></div><div id=second hidden><input type=password name=pass><button type=submit>Sign in</button></div></form>')
   }
   if(dest.pathname==="/login" && form.get("identifier")==="owner" && form.get("pass")==="fixture"){
     passwords++
     return res.end('<form action="/verify" method=post><input autocomplete=one-time-code name=code></form>')
   }
   if(dest.pathname==="/verify" && form.get("code")==="123456"){
     codes++
     res.writeHead(303,{Location:routeSpec.service+"/callback?state="+stateToken})
     return res.end()
   }
   res.end("Unexpected request")
 })
}).listen(8443,"127.0.0.1")
function publicAddress(){return false}
`
  const source = readFileSync(
    join(import.meta.dir, "website-chrome.cjs"),
    "utf8",
  )
    .replace(
      "const route = null",
      pilot ? "const route = routeSpec" : "const route = null",
    )
    .replace(
      "const addresses = await resolve4(match[1])",
      'const addresses = ["vault.example.org","business.example.org"].includes(match[1])?["127.0.0.1"]:[]',
    )
    .replace("!addresses.every(publicAddress)", 'addresses[0]!=="127.0.0.1"')
    .replace("connect(443,", "connect(8443,")
    .replace(
      '"--headless=new"',
      '"--ignore-certificate-errors-spki-list="+pin,"--headless=new"',
    )
  const child = spawn(
    "docker",
    [
      "run",
      "--rm",
      "--network",
      "none",
      "-i",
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
      fixture + source,
    ],
    { stdio: ["pipe", "pipe", "ignore"] },
  )
  return websitePipe(child, () => child.stdin.end())
}
