#!/bin/sh
# Atomic, symlink-safe OAuth credential helper for the opencode desktop
# container. Receives JSON on stdin (never argv) and handles:
#   - op="apply":   materialize active account credentials for one provider
#   - op="clear":   wipe active account credentials for one provider
#   - op="capture": read allowlisted credential files (<=256 KiB, O_NOFOLLOW)
set -eu
export HOME="${HOME:-/home/agent}"

exec python3 /dev/fd/3 3<<'PY'
import errno
import fcntl
import json
import os
import re
import subprocess
import sys
import uuid

MAX_TOTAL_BYTES = 256 * 1024
ALLOWED_PROVIDERS = {"openai", "codex", "claude-code", "antigravity"}
AGY_TOKEN_RE = re.compile(r"^antigravity-oauth-token[A-Za-z0-9._-]{0,64}$")
STAGING_HOME_RE = re.compile(
    r"^/tmp/ob-oauth-login-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$",
    re.IGNORECASE,
)


def fail(msg: str) -> None:
    sys.stderr.write(msg + "\n")
    sys.exit(1)


def fsync_dir(path: str) -> None:
    try:
        fd = os.open(path, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
    except OSError:
        pass


def ensure_no_symlink_dir(root: str, rel_parts: list[str], mode: int = 0o700) -> str:
    cur = root
    if os.path.islink(cur):
        fail("refusing symlink root")
    for part in rel_parts:
        if part in ("", ".", "..") or "/" in part:
            fail("invalid path component")
        cur = os.path.join(cur, part)
        if os.path.islink(cur):
            fail(f"refusing symlink directory: {part}")
        if not os.path.exists(cur):
            os.mkdir(cur, mode)
        elif not os.path.isdir(cur):
            fail(f"expected directory: {part}")
    return cur


def safe_read_file(root: str, rel_path: str, remaining: list[int]) -> str | None:
    parts = rel_path.split("/")
    cur = root
    if os.path.islink(cur):
        fail("refusing symlink root")
    for part in parts[:-1]:
        if part in ("", ".", ".."):
            fail("invalid path component")
        cur = os.path.join(cur, part)
        if os.path.islink(cur):
            fail("refusing symlink ancestor")
        if not os.path.isdir(cur):
            return None
    target = os.path.join(cur, parts[-1])
    flags = (
        os.O_RDONLY
        | getattr(os, "O_NOFOLLOW", 0)
        | getattr(os, "O_NONBLOCK", 0)
    )
    try:
        fd = os.open(target, flags)
    except FileNotFoundError:
        return None
    except OSError as exc:
        if exc.errno == errno.ELOOP:
            fail("refusing symlink file")
        return None
    try:
        st = os.fstat(fd)
        if (st.st_mode & 0o170000) != 0o100000:
            fail("refusing non-regular file")
        if st.st_size > remaining[0]:
            fail("credential payload exceeds 256 KiB bound")
        chunks = []
        total = 0
        while True:
            chunk = os.read(fd, 65536)
            if not chunk:
                break
            total += len(chunk)
            if total > remaining[0]:
                fail("credential payload exceeds 256 KiB bound")
            chunks.append(chunk)
        remaining[0] -= total
        return b"".join(chunks).decode("utf-8")
    finally:
        os.close(fd)


def atomic_write_file(
    root: str,
    rel_path: str,
    content: str,
    mode: int = 0o600,
    max_bytes: int = MAX_TOTAL_BYTES,
) -> None:
    raw = content.encode("utf-8")
    if len(raw) > max_bytes:
        fail(f"file payload exceeds {max_bytes} byte bound")
    parts = rel_path.split("/")
    parent = ensure_no_symlink_dir(root, parts[:-1], 0o700)
    target = os.path.join(parent, parts[-1])
    if os.path.islink(target):
        fail("refusing symlink target")
    tmp = os.path.join(parent, f".{parts[-1]}.{uuid.uuid4().hex}.tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0), mode)
    try:
        view = memoryview(raw)
        written = 0
        while written < len(raw):
            n = os.write(fd, view[written:])
            if n <= 0:
                fail("short write")
            written += n
        os.fsync(fd)
    except Exception:
        os.close(fd)
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
    os.close(fd)
    os.replace(tmp, target)
    fsync_dir(parent)


def check_no_symlink_ancestors(root: str, rel_parts: list[str]) -> str | None:
    cur = root
    if os.path.islink(cur):
        fail("refusing symlink root")
    for part in rel_parts:
        if part in ("", ".", "..") or "/" in part:
            fail("invalid path component")
        cur = os.path.join(cur, part)
        if os.path.islink(cur):
            fail(f"refusing symlink ancestor: {part}")
        if not os.path.exists(cur):
            return None
        if not os.path.isdir(cur):
            fail(f"expected directory: {part}")
    return cur


def safe_remove_rel(root: str, rel_path: str) -> None:
    parts = rel_path.split("/")
    parent = check_no_symlink_ancestors(root, parts[:-1])
    if parent is None:
        return
    target = os.path.join(parent, parts[-1])
    try:
        if os.path.islink(target) or os.path.isfile(target):
            os.unlink(target)
            fsync_dir(parent)
    except FileNotFoundError:
        pass


def remove_if_exists(path: str) -> None:
    try:
        if os.path.islink(path) or os.path.isfile(path):
            os.unlink(path)
    except FileNotFoundError:
        pass


def patch_opencode_openai(home: str, entry: dict | None) -> None:
    auth_dir = ensure_no_symlink_dir(home, [".local", "share", "opencode"], 0o700)
    lock_path = os.path.join(auth_dir, ".team-auth.lock")
    lock_fd = os.open(lock_path, os.O_CREAT | os.O_RDWR | getattr(os, "O_NOFOLLOW", 0), 0o600)
    try:
        fcntl.flock(lock_fd, fcntl.LOCK_EX)
        rem = [MAX_TOTAL_BYTES * 4]
        raw = safe_read_file(home, ".local/share/opencode/auth.json", rem)
        doc = {}
        if raw:
            try:
                parsed = json.loads(raw)
                if isinstance(parsed, dict):
                    doc = parsed
            except Exception:
                doc = {}
        if entry is None:
            doc.pop("openai", None)
        else:
            doc["openai"] = entry
        atomic_write_file(
            home,
            ".local/share/opencode/auth.json",
            json.dumps(doc, indent=2) + "\n",
            0o600,
            MAX_TOTAL_BYTES * 4,
        )
    finally:
        try:
            fcntl.flock(lock_fd, fcntl.LOCK_UN)
        finally:
            os.close(lock_fd)


def patch_claude_oauth_account(home: str, oauth_account: dict | None) -> None:
    rem = [MAX_TOTAL_BYTES * 8]
    raw = safe_read_file(home, ".claude.json", rem)
    doc = {}
    if raw:
        try:
            parsed = json.loads(raw)
            if isinstance(parsed, dict):
                doc = parsed
        except Exception:
            doc = {}
    if oauth_account is None:
        doc.pop("oauthAccount", None)
    else:
        doc["oauthAccount"] = oauth_account
    atomic_write_file(
        home,
        ".claude.json",
        json.dumps(doc, indent=2) + "\n",
        0o600,
        MAX_TOTAL_BYTES * 8,
    )


def update_active_marker(home: str, provider: str, marker: dict | None) -> None:
    rem = [MAX_TOTAL_BYTES]
    raw = safe_read_file(home, ".open-bot/cli-bridge/active-accounts.json", rem)
    doc = {}
    if raw:
        try:
            parsed = json.loads(raw)
            if isinstance(parsed, dict):
                doc = parsed
        except Exception:
            doc = {}
    if marker is None:
        doc.pop(provider, None)
    else:
        doc[provider] = marker
    atomic_write_file(
        home,
        ".open-bot/cli-bridge/active-accounts.json",
        json.dumps(doc, indent=2) + "\n",
        0o600,
    )


def clear_provider_usage_cache(home: str, provider: str) -> None:
    rem = [MAX_TOTAL_BYTES * 2]
    raw = safe_read_file(home, ".open-bot/cli-bridge/subscription-usage.json", rem)
    if not raw:
        return
    try:
        doc = json.loads(raw)
    except Exception:
        return
    if not isinstance(doc, dict):
        return
    changed = False
    for section in ("items", "backoffUntil", "lastPollAt"):
        bucket = doc.get(section)
        if isinstance(bucket, dict) and provider in bucket:
            bucket.pop(provider, None)
            changed = True
    if changed:
        atomic_write_file(
            home,
            ".open-bot/cli-bridge/subscription-usage.json",
            json.dumps(doc, indent=2) + "\n",
            0o600,
        )


def clear_provider_models_cache(home: str, provider: str) -> None:
    if provider == "antigravity":
        safe_remove_rel(home, ".open-bot/cli-bridge/antigravity-models.json")
    elif provider == "codex":
        safe_remove_rel(home, ".open-bot/cli-bridge/codex-models.json")


def capture_provider(root: str, provider: str) -> dict:
    rem = [MAX_TOTAL_BYTES]
    files = {}
    claude_oauth_account = None
    openai_entry = None

    if provider == "codex":
        content = safe_read_file(root, ".codex/auth.json", rem)
        if content:
            files[".codex/auth.json"] = content
    elif provider == "openai":
        raw = safe_read_file(root, ".local/share/opencode/auth.json", [MAX_TOTAL_BYTES * 4])
        if raw:
            try:
                parsed = json.loads(raw)
            except Exception:
                parsed = None
            if isinstance(parsed, dict) and isinstance(parsed.get("openai"), dict):
                entry = parsed["openai"]
                if entry.get("type") == "oauth":
                    encoded = json.dumps(entry)
                    if len(encoded.encode("utf-8")) > MAX_TOTAL_BYTES:
                        fail("openai entry exceeds 256 KiB bound")
                    openai_entry = entry
    elif provider == "claude-code":
        creds = safe_read_file(root, ".claude/.credentials.json", rem)
        if creds:
            files[".claude/.credentials.json"] = creds
        cfg_raw = safe_read_file(root, ".claude.json", [MAX_TOTAL_BYTES * 8])
        if cfg_raw:
            try:
                cfg = json.loads(cfg_raw)
                if isinstance(cfg, dict) and isinstance(cfg.get("oauthAccount"), dict):
                    acct = cfg["oauthAccount"]
                    if len(json.dumps(acct).encode("utf-8")) <= 32768:
                        claude_oauth_account = acct
            except Exception:
                pass
        if creds and claude_oauth_account is None:
            try:
                env = dict(os.environ)
                env["HOME"] = root
                env["CLAUDE_CONFIG_DIR"] = os.path.join(root, ".claude")
                res = subprocess.run(
                    ["claude", "auth", "status", "--json"],
                    env=env,
                    capture_output=True,
                    text=True,
                    timeout=5,
                    check=False,
                )
                if res.returncode == 0 and res.stdout:
                    st_doc = json.loads(res.stdout[:32768])
                    if isinstance(st_doc, dict) and (st_doc.get("email") or st_doc.get("accountUuid") or st_doc.get("orgId")):
                        claude_oauth_account = {
                            k: v
                            for k, v in {
                                "accountUuid": st_doc.get("accountUuid"),
                                "emailAddress": st_doc.get("email") or st_doc.get("emailAddress"),
                                "organizationUuid": st_doc.get("orgId") or st_doc.get("organizationUuid"),
                                "organizationName": st_doc.get("orgName") or st_doc.get("organizationName"),
                            }.items()
                            if isinstance(v, str) and v
                        } or None
            except Exception:
                pass
    elif provider == "antigravity":
        agy_dir = os.path.join(root, ".gemini", "antigravity-cli")
        if not os.path.islink(os.path.join(root, ".gemini")) and not os.path.islink(agy_dir) and os.path.isdir(agy_dir):
            for name in sorted(os.listdir(agy_dir)):
                if not AGY_TOKEN_RE.match(name):
                    continue
                content = safe_read_file(root, f".gemini/antigravity-cli/{name}", rem)
                if content:
                    files[f".gemini/antigravity-cli/{name}"] = content

    return {
        "files": files,
        "claudeOauthAccount": claude_oauth_account,
        "openaiEntry": openai_entry,
    }


def apply_provider(home: str, provider: str, payload: dict) -> None:
    files = payload.get("files") or {}
    if not isinstance(files, dict):
        fail("invalid files payload")
    total_size = 0
    for k, v in files.items():
        if not isinstance(k, str) or not isinstance(v, str):
            fail("invalid file entry")
        total_size += len(v.encode("utf-8"))
    if total_size > MAX_TOTAL_BYTES:
        fail("total payload exceeds 256 KiB")

    if provider == "codex":
        content = files.get(".codex/auth.json")
        if not content:
            fail("missing .codex/auth.json")
        atomic_write_file(home, ".codex/auth.json", content, 0o600)
    elif provider == "openai":
        entry = payload.get("openaiEntry")
        if not isinstance(entry, dict) or entry.get("type") != "oauth":
            fail("missing openaiEntry")
        patch_opencode_openai(home, entry)
    elif provider == "claude-code":
        creds = files.get(".claude/.credentials.json")
        if not creds:
            fail("missing .claude/.credentials.json")
        atomic_write_file(home, ".claude/.credentials.json", creds, 0o600)
        acct = payload.get("claudeOauthAccount")
        if isinstance(acct, dict):
            patch_claude_oauth_account(home, acct)
        else:
            patch_claude_oauth_account(home, None)
    elif provider == "antigravity":
        agy_dir = ensure_no_symlink_dir(home, [".gemini", "antigravity-cli"], 0o700)
        validated = []
        for rel, content in files.items():
            prefix = ".gemini/antigravity-cli/"
            if not rel.startswith(prefix):
                fail("invalid antigravity path")
            name = rel[len(prefix):]
            if not AGY_TOKEN_RE.match(name):
                fail("invalid antigravity token filename")
            validated.append((name, content))
        if not validated:
            fail("no antigravity token files supplied")
        for existing in os.listdir(agy_dir):
            if AGY_TOKEN_RE.match(existing):
                remove_if_exists(os.path.join(agy_dir, existing))
        for name, content in validated:
            atomic_write_file(home, f".gemini/antigravity-cli/{name}", content, 0o600)
        fsync_dir(agy_dir)

    marker = payload.get("marker")
    if isinstance(marker, dict) and isinstance(marker.get("accountId"), str) and isinstance(marker.get("revision"), str):
        update_active_marker(home, provider, {
            "accountId": marker["accountId"],
            "revision": marker["revision"],
        })
    if not payload.get("preserveCaches"):
        clear_provider_usage_cache(home, provider)
        clear_provider_models_cache(home, provider)


def clear_provider(home: str, provider: str) -> None:
    if provider == "codex":
        safe_remove_rel(home, ".codex/auth.json")
    elif provider == "openai":
        patch_opencode_openai(home, None)
    elif provider == "claude-code":
        safe_remove_rel(home, ".claude/.credentials.json")
        patch_claude_oauth_account(home, None)
    elif provider == "antigravity":
        agy_dir = check_no_symlink_ancestors(home, [".gemini", "antigravity-cli"])
        if agy_dir is not None:
            for existing in os.listdir(agy_dir):
                if AGY_TOKEN_RE.match(existing):
                    remove_if_exists(os.path.join(agy_dir, existing))
            fsync_dir(agy_dir)
    update_active_marker(home, provider, None)
    clear_provider_usage_cache(home, provider)
    clear_provider_models_cache(home, provider)


def main() -> None:
    raw = sys.stdin.read(MAX_TOTAL_BYTES * 2)
    try:
        req = json.loads(raw)
    except Exception:
        fail("invalid JSON stdin")
    if not isinstance(req, dict):
        fail("expected JSON object")
    op = req.get("op")
    provider = req.get("provider")
    if provider not in ALLOWED_PROVIDERS:
        fail("unsupported provider")

    home = os.environ.get("HOME", "/home/agent")
    if op == "capture":
        root = req.get("root") or home
        if root != home and not STAGING_HOME_RE.match(str(root)):
            fail("invalid capture root")
        out = capture_provider(str(root), provider)
        sys.stdout.write(json.dumps(out))
    elif op == "apply":
        apply_provider(home, provider, req)
        sys.stdout.write(json.dumps({"ok": True}))
    elif op == "clear":
        clear_provider(home, provider)
        sys.stdout.write(json.dumps({"ok": True}))
    else:
        fail("unsupported op")


if __name__ == "__main__":
    main()
PY
