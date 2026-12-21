import { spawn } from "node:child_process"
import { once } from "node:events"
import { HttpError } from "../http-error"

// Linux amd64 Supabase Edge Runtime v1.83.0. Provision offline, never pull
// on a user's request. The adapter runs one stateless invocation per sandbox.
export const serviceImage =
  "supabase/edge-runtime@sha256:4d50831a5151f3c35a984c0ff939051634b24800e5d9e1093efc3395d34746f2"
const main = `
Deno.serve(async original => {
  if (original.method === "GET") return new Response(null,{status:204})
  const worker = await EdgeRuntime.userWorkers.create({
    servicePath: "/tmp/service", memoryLimitMb: 64, workerTimeoutMs: 3000,
    cpuTimeSoftLimitMs: 400, cpuTimeHardLimitMs: 800, noModuleCache: true,
    importMapPath: null, envVars: [], forceCreate: true,
  })
  const request = new Request("http://service.invalid/", {
    method: "POST", body: await original.text(),
    headers: {"content-type":"application/json"}
  })
  EdgeRuntime.applySupabaseTag(original, request)
  const result = await worker.fetch(request, {signal: original.signal})
  if (result.status !== 200) return new Response(null,{status:502})
  const bytes = new Uint8Array(32768)
  let size = 0
  if (!result.body) return new Response(null,{status:502})
  for await (const chunk of result.body) {
    if (size + chunk.length > bytes.length) return new Response(null,{status:502})
    bytes.set(chunk, size)
    size += chunk.length
  }
  if (!size) return new Response(null,{status:502})
  return new Response(btoa(String.fromCharCode(...bytes.subarray(0,size))))
})
`
const loader = `
import methods from "./methods.ts"
Deno.serve(async req => {
  const {method,input} = await req.json()
  if (!Object.hasOwn(methods,method) || typeof methods[method] !== "function")
    return new Response(null,{status:404})
  return Response.json(await methods[method](input))
})
`
// Only the supervisor writes stdout. Code and arguments travel over stdin,
// never via shell interpolation, startup arguments or container metadata.
const supervisor = `
set -euo pipefail
umask 077
mkdir main service
for file in main/index.ts service/index.ts service/methods.ts input; do
  IFS= read -r frame
  printf '%s' "$frame" | base64 -d > "$file"
done
edge-runtime start --main-service /tmp/main --ip 127.0.0.1 --port 9000 --policy oneshot --max-parallelism 1 --quiet </dev/null >/dev/null 2>/dev/null &
pid=$!
trap 'kill -KILL "$pid" 2>/dev/null || true' EXIT
# A listening socket can precede a ready main worker. Only retry the
# readiness request. The actual invocation is sent exactly once.
ready=0
for i in {1..100}; do
  if { exec 3<>/dev/tcp/127.0.0.1/9000; } 2>/dev/null; then
    printf 'GET /ready HTTP/1.1\\r\\nHost: localhost\\r\\nConnection: close\\r\\n\\r\\n' >&3
    if IFS= read -r status <&3 && [[ $status == "HTTP/1.1 204 "* ]]; then ready=1; break; fi
    exec 3>&-
  fi
  kill -0 "$pid" || exit 1
  sleep 0.03
done
[[ $ready == 1 ]]
exec 3>&-
exec 3<>/dev/tcp/127.0.0.1/9000
printf 'POST / HTTP/1.1\\r\\nHost: localhost\\r\\nContent-Type: application/json\\r\\nConnection: close\\r\\nContent-Length: %s\\r\\n\\r\\n' "$(wc -c < input)" >&3
cat input >&3
IFS= read -r status <&3
[[ $status == "HTTP/1.1 200 "* ]]
while IFS= read -r line <&3 && [[ $line != $'\\r' ]]; do :; done
head -c 45000 <&3
`

export type ServiceRunner = (
  source: string,
  method: string,
  input: unknown,
  signal: AbortSignal,
) => Promise<unknown>
const unavailable = () =>
  new HttpError(503, "Service worker unavailable", "service_unavailable")
export const runService: ServiceRunner = async (
  source,
  method,
  input,
  signal,
) => {
  signal.throwIfAborted()
  const name = "ob-service-" + crypto.randomUUID()
  const child = spawn(
    "docker",
    [
      "run",
      "--rm",
      "--pull",
      "never",
      "-i",
      "--name",
      name,
      "--platform",
      "linux/amd64",
      "--network",
      "none",
      "--read-only",
      "--no-healthcheck",
      "--log-driver",
      "none",
      "--tmpfs",
      "/tmp:size=32m,noexec,nosuid,nodev,mode=1777",
      "--workdir",
      "/tmp",
      "--user",
      "65534:65534",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--memory",
      "384m",
      "--memory-swap",
      "384m",
      "--cpus",
      "1",
      "--pids-limit",
      "96",
      "--ulimit",
      "nofile=256:256",
      "--ulimit",
      "core=0:0",
      "--entrypoint",
      "/usr/bin/env",
      serviceImage,
      "-i",
      "HOME=/tmp",
      "DENO_DIR=/tmp/deno",
      "PATH=/usr/local/bin:/usr/bin:/bin",
      "timeout",
      "-s",
      "KILL",
      "9",
      "bash",
      "-c",
      supervisor,
    ],
    {
      stdio: ["pipe", "pipe", "ignore"],
      timeout: 12000,
      killSignal: "SIGKILL",
    },
  )
  const kill = () => {
    child.kill("SIGKILL")
  }
  signal.addEventListener("abort", kill, { once: true })
  child.stdin.on("error", () => {})
  try {
    const done = once(child, "close")
    done.catch(() => {})
    child.stdin.end(
      [main, loader, source, JSON.stringify({ method, input })]
        .map((text) => Buffer.from(text).toString("base64"))
        .join("\n") + "\n",
    )
    let data = ""
    for await (const part of child.stdout) {
      data += part.toString("ascii")
      if (data.length > 44000) throw unavailable()
    }
    const [code] = await done
    if (code !== 0 || !data || !/^[A-Za-z0-9+/]+={0,2}$/.test(data))
      throw unavailable()
    const bytes = Buffer.from(data, "base64")
    if (bytes.length > 32768 || bytes.toString("base64") !== data)
      throw unavailable()
    signal.throwIfAborted()
    return JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(bytes))
  } catch {
    throw unavailable()
  } finally {
    signal.removeEventListener("abort", kill)
    if (child.exitCode !== 0) {
      kill()
      // The Docker daemon can outlive its CLI. The sandbox has an independent deadline too.
      await once(
        spawn("docker", ["rm", "-f", name], {
          stdio: "ignore",
          timeout: 3000,
          killSignal: "SIGKILL",
        }),
        "close",
      ).catch(() => {})
    }
  }
}
