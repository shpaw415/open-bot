# Desktop node supervision pilot

Stage 1b of the [deployment plan](ovhcloud-scaling-plan.md) connects the placement registry to an isolated Linux supervisor. The controller can inspect, start and stop an existing desktop group through a restricted OpenSSH command. The node alone accesses its Docker socket. Normal Open Bot startup, login, wake, proxy and recovery paths still run locally. No customer traffic enters this pilot.

## Run the verification

Use Bun 1.5.0 on Linux. The controller requires OpenSSH at `/usr/bin/ssh`. The node needs sshd, `/usr/bin/flock`, `/usr/bin/docker` and access to `/var/run/docker.sock`. Run this from a dedicated checkout. The normal [control image](../deploy/Dockerfile) lacks the SSH client and installs Docker under `/usr/local/bin`. The first command uses an in-memory Docker substitute and real placement transactions. The second also needs a disposable machine with local Docker access, a cached Alpine image, OpenSSH client and server, a non-root account with a private writable home and permission to start a loopback test daemon. It does not change the system SSH configuration.

```sh
bun --no-env-file test packages/db/src/placement.test.ts apps/control/src/nodes/supervisor.test.ts
TEST_NODE_DOCKER=1 bun --no-env-file test --timeout 60000 apps/control/src/nodes
```

The [integration test](../apps/control/src/nodes/ssh.test.ts) generates throwaway host and client keys, starts a loopback SSH server and creates four network-disabled containers from the local image ID. It exercises a three-member grant, rejects a mismatched host key, unapproved identity and stale assignment, rotates the client key, verifies retirement and leaves the fourth container untouched. It removes its fixtures on exit. These containers run sleep. This checks the transport and lifecycle against Docker. It does not boot a real user environment, verify application readiness, migrate storage or test a physical second host.

## Trust and provisioning

Use only disposable, independently reviewed workloads. A trusted operator provisions one fresh directory and one dedicated client key per assignment. Use a private Linux host, an isolated SSH account and an operator-controlled supervisor checkout. Docker access is privileged. Keep the login environment, command path, shell startup files, keys and grant files outside every workload. Disable forwarding, interactive access, password login, user environment changes and alternative authentication routes for this account.

1. Reserve a desktop using the [desktop builder](../apps/control/src/desktop-placement.ts) and Stage 1a registry. Verify the placement, resource limits, volume ownership, images, network and container configuration independently. Only pre-created containers with restart policy `no` are supported. Each full container ID belongs to one grant. Never reuse a group, generation or directory.
2. Compute [binding(placement)](../apps/control/src/nodes/protocol.ts) from the approved row. It binds node, owner, workload, generation, resource limits, region, pin and volume IDs. In the private directory put `grant.json` with exactly the fields `binding`, `memory`, `agent`, `screen`. Use the digest and three full Docker container IDs. Set `memory` to JSON null when OpenViking is managed separately. Provision `lifecycle.lock` once with the exact 64 ASCII bytes of the digest, without a newline. Do this before granting access. Never regenerate, replace or truncate the lock. The directory must survive controller and node restarts.
3. Bind the client's public key with [OpenSSH restrict and command](https://man.openbsd.org/sshd.8#AUTHORIZED_KEYS_FILE_FORMAT). Use absolute trusted paths. The forced command runs Bun with `--no-env-file`, the [supervisor entry point](../apps/control/src/nodes/supervisor.ts) and the fixed grant directory as its only argument. Never expand the client command in a shell. See the test for the exact key format.
4. On control, supply [desktopSupervisor](../apps/control/src/nodes/controller.ts) with the placement store and an operator-owned resolver keyed by node and digest. It returns [sshExchange](../apps/control/src/nodes/ssh.ts) with a fixed IP, port, account, dedicated identity file and [pinned known hosts](https://man.openbsd.org/ssh_config.5#StrictHostKeyChecking) file verified independently. Do not derive these from request input. Each exchange opens a new connection. To rotate credentials, provision the replacement with identical restrictions, verify it, switch the resolver and revoke the old key. Allow for in-flight commands during revocation.

## Lifecycle and recovery

Use one controller per instance and one supervisor client per controller. Calls use the generation ID. Adjacent identical requests share the same operation. The node serializes mutations with an exclusive local lock. A wake starts personal memory, agent and screen in order and skips running containers. Responses contain only the request identifier and aggregate Docker status. They never carry secrets, shell input, Docker arguments or container IDs.

An inspection can record `running`, `partial` or `inactive`. The last means all members were down without a confirmed stop. A stop records intent before waiting for the node, durably disables wake and tries every member in reverse order. Only a successful stop reply establishes `stopped`. A stale or lost response leaves the reservation held. Reinspect after restart, resolve pending work against the original grant and retry a requested stop until confirmed. Do not assume a timeout canceled a Docker operation. On ambiguous results, block reassignment until independent reconciliation.

Even after stop, containers and mounts can still exist. No pilot operation calls `removed`. Before explicitly releasing any placement, revoke access, ensure all old processes and commands are fenced, independently verify removal and detachment and preserve the retired record. Never trust restored node grants or controller state without fresh checks.

## Rollout and rollback

Ship control and the DB package together. The extra observed states use the existing text column in migration 0058. Keep the tables and indexes. No new migration, desktop image, public route or Compose service is needed. On rollback stop new pilot requests, retire grants, drain commands, revoke SSH credentials and preserve the directory and reservations for reconciliation. Production routing still requires authenticated application streams, health checks, host failure handling and safe storage handoff.
