"""Exercise a disposable desktop home and /usr/local with no external network."""
from contextlib import contextmanager
import hashlib
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import threading
import uuid


home = Path("/home/agent")
export = home / "workspace/exports/desktop-handoff.txt"
config = home / ".config/open-bot/plugin-transfer.json"
tool = Path("/usr/local/bin/ob-transfer")
sync = "/opt/open-bot/sync-chromium.sh"


@contextmanager
def phase(name):
    try:
        yield
    except Exception:
        # Report only a fixed category. Never echo subprocess output or markers.
        print(name)
        sys.exit(1)


def run(*args, payload=None):
    return subprocess.run(args, input=payload, check=True, text=True,
                          stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                          timeout=25).stdout


def browser(seed):
    session = str(uuid.uuid4())
    profile = home / ".config/chromium-threads" / session
    with phase("sync"):
        run(sync, "pull", session)
    script = ""
    if seed:
        script = f"""
            document.cookie = "transfer={seed['cookie']}; Path=/; Max-Age=3600";
            localStorage.setItem("transfer", "{seed['storage']}");
        """

    class Page(BaseHTTPRequestHandler):
        def do_GET(self):
            self.send_response(200)
            self.send_header("Content-Type", "text/html")
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(f"""<body><script>
                {script}
                document.body.textContent = document.cookie + "|" + localStorage.getItem("transfer");
            </script></body>""".encode())

        def log_message(self, *args):
            pass

    # Keep the origin identical across fresh, network-isolated containers.
    with ThreadingHTTPServer(("127.0.0.1", 18765), Page) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        dom = run("/usr/bin/google-chrome", "--headless=new", "--no-sandbox",
                  "--disable-gpu", "--password-store=basic", "--no-first-run",
                  "--disable-background-networking", f"--user-data-dir={profile}",
                  "--dump-dom", "http://127.0.0.1:18765/")
        server.shutdown()
    match = re.search(r"<body>transfer=([a-f0-9-]+)\|([a-f0-9-]+)</body>", dom)
    if not seed and "<body>|null</body>" in dom:
        print("empty-browser")
        sys.exit(1)
    if not match:
        raise RuntimeError("Missing browser state")
    if seed:
        with phase("sync"):
            run(sync, "push", session)
            # Match screen-down --purge. Pull must use the canonical profile.
            shutil.rmtree(profile)
    return match.groups()


def exercise():
    seed = None
    if sys.argv[1] == "seed":
        seed = {key: str(uuid.uuid4()) for key in
                ("workspace", "plugin", "tool", "cookie", "storage")}
    values = {}
    with phase("workspace"):
        if seed:
            export.parent.mkdir(parents=True)
            export.write_text(seed["workspace"])
        values["workspace"] = export.read_text()
    with phase("plugin"):
        if seed:
            run("/opt/open-bot/apply-plugin-auth.sh", payload=json.dumps({
                "file": config.name, "data": {"settings": {"label": seed["plugin"]}}
            }))
        if stat.S_IMODE(config.stat().st_mode) != 0o600:
            raise RuntimeError("Plugin settings permissions changed")
        values["plugin"] = json.loads(config.read_text())["settings"]["label"]
    with phase("tool"):
        if seed:
            tool.parent.mkdir()
            tool.write_text(f"#!/bin/sh\nprintf '%s' '{seed['tool']}'\n")
            tool.chmod(0o755)
        values["tool"] = run(tool)
    with phase("browser"):
        values["cookie"], values["storage"] = browser(seed)
    if seed and values != seed:
        raise RuntimeError("Source readback failed")
    print(json.dumps({key: hashlib.sha256(value.encode()).hexdigest()
                      for key, value in values.items()}))


exercise()
