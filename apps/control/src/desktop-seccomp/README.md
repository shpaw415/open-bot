# Desktop browser sandbox

[Docker seccomp](https://docs.docker.com/engine/security/seccomp/) uses the profile supplied by the client when launching a container. The Block desktop uses [Moby’s default profile](https://github.com/moby/profiles/blob/8c7b0d245fcc96dcb12ded02e1c2a976933cda90/seccomp/default.json), distributed under the included Apache 2.0 license. The upstream file has SHA-256 `3320527d4568265ac97a077609b1bfd4cfd0d789eeb9239b7e094b1526675406`.

Open Bot appends two rules for amd64 and arm64. Chrome can create its user, PID and network namespaces with `clone`. The namespace mask `0x0e020000` still excludes mount, cgroup, UTS and IPC namespaces. The second rule permits `unshare` only with `CLONE_NEWUSER`. Mount operations, `setns` and the other default restrictions remain unchanged. No extra capability is granted.

When updating the upstream version, review the upstream diff, retain the two scoped additions and update the normalized profile digest in the disk policy test. Run the isolated Docker disk test on a host with unprivileged user namespaces and confirm the rendered Chrome sandbox report.
