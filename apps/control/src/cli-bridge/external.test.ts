import { expect, test } from "bun:test"
import { names } from "../env"
import { runExternal } from "./external"

const user = crypto.randomUUID()
const container = names(user).opencode
const image = "open-bot-opencode:local"
const messages = [{ role: "system", content: "rules" }, { role: "user", content: "hello" }]
const signal = new AbortController().signal
const current = () => true

test("rejects relative commands, stale turns and oversized input before execution", async () => {
  const runtime = { protocol: "cli" as const, argv: ["/bin/false"] }
  await expect(runExternal(user, { ...runtime, argv: ["false"] }, { messages }, signal, true, current)).rejects.toThrow("Invalid external runtime")
  await expect(runExternal(user, runtime, { messages }, signal, true, () => false)).rejects.toThrow("cancelled")
  await expect(runExternal(user, runtime, { messages: [{ role: "user", content: "x".repeat(1048577) }] }, signal, true, current)).rejects.toThrow("Invalid external messages")
})

const acp = String.raw`
import json, sys, os
def send(**body): print(json.dumps(dict(jsonrpc='2.0', **body)), flush=True)
model = 'unset'
for line in sys.stdin:
    req = json.loads(line)
    method = req['method']
    params = req['params']
    result = {}
    if method == 'initialize': result = dict(protocolVersion=1)
    elif method == 'session/new':
        assert params == dict(cwd=os.getcwd(), mcpServers=[])
        result = dict(sessionId='s')
    elif method == 'session/set_model':
        model = params['modelId']
        assert model == 'picked'
    elif method == 'session/prompt':
        assert params['prompt'][0]['text'] == 'system: rules\n\nuser: hello'
        send(id=99, method='session/request_permission', params=dict(options=[dict(kind='allow_once',optionId='yes')]))
        assert json.loads(next(sys.stdin))['error']['code'] == -32601
        update = dict(sessionUpdate='agent_message_chunk', content=dict(type='text', text=model))
        send(method='session/update', params=dict(sessionId='s',update=update))
        result = dict(stopReason='end_turn')
    else: break
    send(id=req['id'], result=result)
`

function docker(...args: string[]) {
  return Bun.spawnSync(["docker", ...args], { timeout: 10000 })
}

test.skipIf(!Bun.which("docker") || !docker("image", "inspect", image).success)("offline desktop: CLI, ACP selection and denial, bounded failures and process cleanup", async () => {
  const fixture = docker("run", "--pull=never", "--rm", "--init", "-d", "--network=none", "--name", container,
    "--workdir", "/home/agent/workspace", "-e", "PRIVATE=secret", "--entrypoint", "/bin/sleep", image, "60")
  expect(fixture.success).toBe(true)
  try {
    const cli = (code: string) => ({ protocol: "cli" as const, argv: ["/usr/bin/python3", "-c", code] })
    const echo = cli(`import json, os, pwd, sys
assert pwd.getpwuid(os.getuid()).pw_name == 'agent'
assert os.getcwd() == '/home/agent/workspace' and os.environ['HOME'] == '/home/agent'
assert set(os.environ) <= {'HOME','PATH','LC_CTYPE'}
print(json.dumps(json.load(sys.stdin)))`)
    const body = await new Response(await runExternal(user, echo, { messages, argv: ["/bin/false"] }, signal, true, current)).json()
    expect(JSON.parse(body.choices[0].message.content)).toEqual({ model: "default", messages })
    expect(body.usage.total_tokens).toBeGreaterThan(0)
    const runtime = { protocol: "acp" as const, argv: ["/usr/bin/python3", "-c", acp] }
    for (const model of ["default", "picked"]) {
      const stream = await runExternal(user, runtime, { messages, model, stream: true }, signal, true, current)
      const data = await new Response(stream).text()
      expect(data).toContain(`"content":"${model === "default" ? "unset" : model}"`)
      expect(data).toContain('"total_tokens":')
      expect(data.endsWith("data: [DONE]\n\n")).toBe(true)
    }
    for (const bad of [cli("raise Exception('secret')"), cli("print('x'*1100000)"), runtime]) {
      await expect(runExternal(user, bad, { messages, model: "unsupported" }, signal, true, current)).rejects.toThrow(/^External turn failed or cancelled$/)
    }
    for (const mode of ["abort", "cancel", "stale"]) {
      let live = true
      const abort = new AbortController()
      const slow = cli(`import subprocess, time
subprocess.Popen(['/bin/sleep','47'])
print('ready',flush=True)
time.sleep(47)`)
      const chat = { messages: [{ role: "user", content: "x".repeat(512000) }], stream: true }
      const reader = (await runExternal(user, slow, chat, abort.signal, true, () => live)).getReader()
      await reader.read()
      expect(new TextDecoder().decode((await reader.read()).value)).toContain("ready")
      if (mode === "cancel") await reader.cancel()
      else {
        if (mode === "abort") abort.abort()
        else live = false
        await expect(reader.read()).rejects.toThrow("cancelled")
      }
      for (let i = 0; i < 20; i++) {
        const top = docker("top", container)
        expect(top.success).toBe(true)
        if (!/python3|sleep 47/.test(top.stdout.toString())) break
        if (i === 19) throw new Error("desktop process still running")
        await Bun.sleep(100)
      }
    }
  } finally {
    docker("rm", "-f", fixture.stdout.toString().trim())
  }
}, 30000)

test.skipIf(!Bun.which("docker") || !docker("image","inspect",image).success)("disposable connector CLI and ACP use a fresh offline filesystem",async()=>{
  const cli={protocol:"cli" as const,sandbox:true,image,argv:["/usr/bin/python3","-c",`
import os,sys,json
assert os.getuid()==65534 and os.getcwd()=="/tmp" and os.environ["HOME"]=="/tmp"
assert not os.path.exists("/home/agent/.local/share/opencode/auth.json")
assert len(open("/proc/net/route").readlines())==1
assert not os.path.exists("/tmp/private-turn")
open("/tmp/private-turn","w").close()
print(json.load(sys.stdin)["model"])
`]}
  for (const model of ["a","b"]) {
    const data=await new Response(await runExternal(user,cli,{messages,model},signal,true,current)).json()
    expect(data.choices[0].message.content.trim()).toBe(model)
  }
  const runtime={protocol:"acp" as const,sandbox:true,image,argv:["/usr/bin/python3","-c",acp]}
  const data=await new Response(await runExternal(user,runtime,{messages,model:"picked"},signal,true,current)).json()
  expect(data.choices[0].message.content).toBe("picked")
},30000)
