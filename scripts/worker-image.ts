// Bare test harnesses can bypass the supervisor. Reject the older transport
// before collecting evidence, including in standalone benchmark modes.
export function verifyLocalWorkerImage(
  image: string,
  env: Record<string, string | undefined>,
) {
  const local = Bun.spawnSync(
    [
      "docker",
      "--host=unix:///var/run/docker.sock",
      "image",
      "inspect",
      "-f",
      '{{.Id}} {{.Os}}/{{.Architecture}} {{index .Config.Labels "org.open-bot.worker.invocation"}}',
      image,
    ],
    { env, timeout: 15000, stderr: "ignore" },
  )
  if (
    local.exitCode !== 0 ||
    local.stdout.toString().trim() !== `${image} linux/amd64 ack-v1`
  )
    throw Error("Expected a pinned local Linux amd64 Worker image with ack-v1")
}
