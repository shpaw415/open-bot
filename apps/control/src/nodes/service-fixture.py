"""Loopback-only service doubles in disposable, network-disabled containers."""
import base64
import hashlib
import http.server
import json
import os
import re
from pathlib import Path
import signal
import sys
import threading
import time


label = sys.argv[2] if len(sys.argv) > 2 else ""
# In the mixed workspace Bob receives the first receipt and loses the next.
workspace_review = label.startswith("workspaceReview:")
label = label.removeprefix("workspaceReview:")
review = workspace_review or label.startswith("review:")
label = label.removeprefix("review:")
followups = review or label.startswith("followups:")
label = label.removeprefix("followups:")
interactive = label.startswith("interactive:")
label = label.removeprefix("interactive:")
react = label.startswith("react:")
label = label.removeprefix("react:")
dashboard = react or interactive or followups or label.startswith("dashboard:")
label = label.removeprefix("dashboard:")
owner = label or "alice"
password = "fixture" + label
authorization = "Basic " + base64.b64encode(("opencode:" + password).encode()).decode()


class Service(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def do_GET(self):
        port = self.server.server_port
        if self.path == {4096: "/global/health", 6080: "/vnc.html", 1933: "/health"}.get(port):
            expected = authorization if port == 4096 else None
            if self.headers.get("Authorization") != expected:
                return self.send_error(401)
            self.send_response(200)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        if port in (4700, 4740):
            if self.path != "/" or self.headers.get("Accept") != "text/html":
                return self.send_error(400)
            if any(self.headers.get(key) for key in ("Authorization", "Cookie", "Origin", "Referer")):
                return self.send_error(403)
            page_label = "Test 🌍" if port == 4700 else "Plugin 🌍"
            payload = ("<!doctype html><p>" + page_label * 12000 + "</p>").encode()
            if dashboard and port == 4740:
                payload = f"<!doctype html><p>Report for {owner}</p><script>document.body.textContent='unsafe'</script>".encode()
                if react:
                    payload = (workspace / "report.html").read_bytes()
                elif interactive:
                    script = f'document.querySelector("button").onclick=()=>document.querySelector("output").textContent="{owner} clicked"'
                    payload += f"<button>Count</button><output>Ready</output><script>{script}</script>".encode()
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(payload)))
            self.send_header("Set-Cookie", "forbidden=1")
            self.end_headers()
            self.wfile.write(payload)
            return
        if port == 4096 and self.path.startswith("/session"):
            if self.headers.get("Authorization") != authorization:
                return self.send_error(401)
            if self.headers.get("Cookie") or self.headers.get("Accept") != "application/json":
                return self.send_error(400)
            if self.path == "/session":
                data = [{"id": "ses_demo", "title": label or "Remote history"}]
            elif self.path == "/session/status":
                busy = self.server.prompt and not (followups and self.server.reply)
                data = {"ses_demo": {"type": "busy" if busy else "idle"}}
            elif self.path == "/session/ses_demo/message":
                data = [
                    {"info": {"id": "m1", "role": "user", "sessionID": "ses_demo"},
                     "parts": [{"type": "text", "text": "hello"}]},
                    {"info": {"id": "m2", "role": "assistant", "sessionID": "ses_demo"},
                     "parts": [{"type": "tool", "state": {"output": "x" * 100000}}]},
                ]
                conversation = Path("/pilot/home/conversation")
                if conversation.is_file():
                    data[0]["info"]["summary"] = {"diffs": []}
                    data[0]["parts"][0]["text"] = conversation.read_text()
                    data[1]["info"].update(parentID="m1", finish="stop", time={"completed": 3})
                    data[1]["parts"] = [{"type": "text", "text": "received"}]
                if dashboard:
                    # A duplicate POST must fail the readback check even if
                    # it was refused and left the transcript unchanged.
                    expected = 2 if getattr(self.server, "second", None) else 1
                    if getattr(self.server, "attempts", 0) > expected:
                        return self.send_error(409)
                    data[0]["parts"][0]["text"] = "hello " + owner
                    data[:0] = [
                        {"info": {"id": f"old-{i}", "role": "user", "sessionID": "ses_demo"},
                         "parts": [{"type": "text", "text": f"{owner} <b>{i}</b>"}]}
                        for i in range(49)
                    ]
                if label == "scheduled":
                    data[0]["info"]["time"] = {"created": 1}
                    data[1]["info"]["time"] = {"created": 2, "completed": 3}
                if self.server.prompt:
                    data.append({"info": {"id": "m3", "role": "user", "sessionID": "ses_demo"},
                                 "parts": self.server.prompt["parts"]})
                    if dashboard:
                        if self.server.reply:
                            data.append({"info": {"id": "m4", "role": "assistant", "sessionID": "ses_demo"},
                                         "parts": [{"type": "text", "text": self.server.reply}]})
                            if self.server.reply == "Partial reply":
                                self.server.preview_read.set()
                                # Deliver the old snapshot after the next heartbeat.
                                time.sleep(3)
                        if getattr(self.server, "second", None):
                            data.append({"info": {"id": "m5", "role": "user", "sessionID": "ses_demo"},
                                         "parts": self.server.second["parts"]})
                        self.server.readback.set()
            else:
                return self.send_error(404)
            payload = json.dumps(data).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(payload)))
            self.send_header("Set-Cookie", "forbidden=1")
            self.end_headers()
            self.wfile.write(payload)
            return
        if self.server.server_port == 4096 and self.path == "/event":
            if self.headers.get("Authorization") == authorization:
                if self.headers.get("Cookie") or self.headers.get("Accept") != "text/event-stream":
                    return self.send_error(400)
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream; charset=utf-8")
                self.send_header("Transfer-Encoding", "chunked")
                self.end_headers()
                for part in [b'data: {"type":"file.', b'edited","properties":{"file":"remote"}}\n\n']:
                    self.wfile.write(b"%x\r\n" % len(part) + part + b"\r\n")
                if dashboard and not self.server.reply and self.server.readback.wait(30):
                    # Allow the initial readback to settle before the assistant replies.
                    time.sleep(4)
                    self.server.reply = "Partial reply" if owner == "bob" else "Reply to " + owner
                    event = {"type": "message.part.updated", "properties": {
                        "part": {"sessionID": "ses_demo", "type": "text", "text": "private event"}}}
                    part = b"data: " + json.dumps(event).encode() + b"\n\n"
                    self.wfile.write(b"%x\r\n" % len(part) + part + b"\r\n")
                    if owner == "bob" and self.server.preview_read.wait(10):
                        self.server.reply = "Reply to " + owner
                        self.wfile.write(b"%x\r\n" % len(part) + part + b"\r\n")
                time.sleep(30)
                return
            if self.headers.get("Authorization") != "Basic fixture":
                return self.send_error(401)
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            self.wfile.write(b"data: connected\n\n")
            time.sleep(30)
        elif self.server.server_port == 6080 and self.path == "/websockify?token=ses_demo":
            key = self.headers["Sec-WebSocket-Key"]
            if not key or self.headers.get("Cookie") or self.headers.get("Authorization"):
                return self.send_error(400)
            accept = hashlib.sha1((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode())
            self.send_response(101)
            self.send_header("Upgrade", "websocket")
            self.send_header("Connection", "Upgrade")
            self.send_header("Sec-WebSocket-Accept", base64.b64encode(accept.digest()).decode())
            self.end_headers()
            self.wfile.write(bytes([130, 12]) + b"RFB 003.008\n")
            frame = self.rfile.read(9)
            if len(frame) == 9 and frame[:2] == bytes([130, 131]):
                self.wfile.write(bytes([130, 3]) + bytes(frame[i+6] ^ frame[i+2] for i in range(3)))
            self.rfile.read(1)
            self.close_connection = True
        elif self.server.server_port == 6080 and self.path == "/websockify?token=raw":
            if self.headers.get("Sec-WebSocket-Key") != "dGhlIHNhbXBsZSBub25jZQ==":
                return self.send_error(400)
            self.send_response(101)
            self.send_header("Upgrade", "websocket")
            self.send_header("Connection", "Upgrade")
            self.send_header("Sec-WebSocket-Accept", "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=")
            self.end_headers()
            if self.rfile.read(9) == bytes([130, 131, 1, 2, 3, 4, 1, 253, 131]):
                self.wfile.write(bytes([130, 3, 0, 255, 128]))
            self.close_connection = True
        else:
            self.send_error(404)

    def do_POST(self):
        payload = self.rfile.read(int(self.headers["Content-Length"]))
        if label == "hook" and self.server.server_port == 4740:
            if self.path != "/events/login" or self.headers.get("Content-Type") != "application/json":
                return self.send_error(400)
            if any(self.headers.get(key) for key in ("Authorization", "Cookie", "Origin", "Referer", "X-Open-Bot-Webhook-Secret")):
                return self.send_error(401)
            if self.headers.get("X-Open-Bot-Page-Token") != "a" * 64 or self.headers.get("X-Open-Bot-Owner-Token") != "b" * 64:
                return self.send_error(403)
            event = json.loads(payload)
            if not isinstance(event.pop("at", None), int) or event != {
                "event": "user.login", "pluginId": "report",
                "presence": {"online": False, "connections": 0, "graceMs": 60000},
            }:
                return self.send_error(400)
            if getattr(self.server, "received", False):
                return self.send_error(409)
            self.server.received = True
            self.send_response(204)
            self.end_headers()
            return
        if self.server.server_port == 4096 and self.path == "/session/ses_demo/prompt_async":
            if self.headers.get("Authorization") != authorization or self.headers.get("Cookie"):
                return self.send_error(401)
            if dashboard:
                self.server.attempts = getattr(self.server, "attempts", 0) + 1
            second = (followups and (owner == "alice" or workspace_review) and self.server.reply
                      and not getattr(self.server, "second", None))
            if (self.server.prompt and not second) or self.headers.get("Content-Type") != "application/json":
                return self.send_error(409)
            turn = json.loads(payload)
            text = turn["parts"][0]["text"]
            if dashboard:
                greeting = f"Bonjour {owner} 🌍"
                if review:
                    if text != ("Merci 🌍" if second else greeting):
                        return self.send_error(400)
                elif followups and (second or owner == "bob"):
                    files = [("notes.txt", (f"test upload {owner} 🌍\n" * 6000).encode())]
                    if second:
                        files.append(("after.txt", b"after"))
                    uploads = Path("/home/agent/workspace/uploads")
                    prefix = "" if second else greeting + "\n\n"
                    paths = text.removeprefix(prefix).split("\n")
                    if not text.startswith(prefix) or len(paths) != len(files):
                        return self.send_error(400)
                    for path, (name, content) in zip(paths, files):
                        if not re.fullmatch(f"Joined file: {uploads}/[a-f0-9]{{16}}-{re.escape(name)}", path):
                            return self.send_error(400)
                        if Path(path.removeprefix("Joined file: ")).read_bytes() != content:
                            return self.send_error(400)
                    if len(list(uploads.iterdir())) != len(files):
                        return self.send_error(400)
                    if not turn.pop("system", "").startswith("The user joined files"):
                        return self.send_error(400)
                elif text != greeting:
                    return self.send_error(400)
            elif label == "scheduled":
                if text != "Scheduled greeting":
                    return self.send_error(400)
            else:
                match = re.fullmatch(r"Bonjour 🌍\n\nJoined file: (/home/agent/workspace/uploads/[a-f0-9]{16}-notes\.txt)", text)
                if not match or Path(match[1]).read_bytes() != ("test upload 🌍\n" * 6000).encode():
                    return self.send_error(400)
                if not turn.pop("system", "").startswith("The user joined files"):
                    return self.send_error(400)
            if turn != {"model": {"providerID": "fixture", "modelID": "chat"},
                        "agent": "build", "parts": [{"type": "text", "text": text}]}:
                return self.send_error(400)
            if second:
                self.server.second = turn
            else:
                self.server.prompt = turn
            if dashboard and owner == "bob" and (not workspace_review or second):
                # Accept the turn but lose the acknowledgement.
                self.close_connection = True
                return
            self.send_response(204)
            self.send_header("Set-Cookie", "forbidden=1")
            self.end_headers()
            return
        if self.server.server_port == 1933 and self.path == "/api/v1/search/find":
            if self.headers.get("X-OpenViking-Actor-Peer") == "user-" + owner:
                seed = ("agent\0fixture-root" + label).encode()
                secret = hashlib.sha256(seed).hexdigest().encode()
                key = "ZGVza3RvcA.YWdlbnQ." + base64.urlsafe_b64encode(secret).decode().rstrip("=")
                if (self.headers.get("Authorization") != "Bearer " + key or
                        self.headers.get("X-API-Key") != key or self.headers.get("Cookie")):
                    return self.send_error(401)
                query = json.loads(payload)
                root = "viking://user/agent/memories/"
                if query == {"query": "Open Bot handoff", "target_uri": root, "limit": 6}:
                    hit = {"uri": root + "preferences/desktop-handoff.md",
                           "abstract": Path("/pilot/memory/marker").read_text()}
                elif query not in [{"query": "health probe", "target_uri": root, "limit": 1},
                                 {"query": "salut 🌍", "target_uri": root, "limit": 6}]:
                    return self.send_error(400)
                else:
                    hit = {"uri": root + "greeting.md", "abstract": label or "Bonjour 🌍"}
                body = json.dumps({"status": "ok", "result": {"memories": [hit]}}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Set-Cookie", "forbidden=1")
                self.end_headers()
                self.wfile.write(body)
                return
            if self.headers.get("X-API-Key") != "fixture":
                return self.send_error(401)
            payload = b"memory:" + payload
        elif self.server.server_port == 4096 and self.path == "/session/demo/prompt_async":
            if self.headers.get("Authorization") != "Basic fixture":
                return self.send_error(401)
            payload = b"chat:" + payload
        else:
            return self.send_error(404)
        self.send_response(200)
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(payload)


signal.alarm(120)
if os.environ.get("TEST_X11"):
    # In a network-disabled agent container the only client is the
    # corresponding computer sidecar on our private X11 socket.
    vnc = Path("/home/agent/.open-bot/vnc")
    (vnc / "ses_demo.hold").touch()
    (vnc / "ses_demo").write_text("computer::5902\n")
    claim = Path("/run/open-bot/screens/ses_demo")
    claim.mkdir()
    (claim / "display").write_text("2\n")
    import ctypes
    import subprocess
    subprocess.Popen(["Xvfb", ":2", "-screen", "0", "320x240x24", "-nolisten", "tcp", "-ac"])
    x = ctypes.CDLL("libX11.so.6")
    x.XOpenDisplay.restype = ctypes.c_void_p
    for _ in range(100):
        display = ctypes.c_void_p(x.XOpenDisplay(b":2"))
        if display.value:
            break
        time.sleep(0.05)
    assert display.value
    window = x.XDefaultRootWindow(display)
    x.XSelectInput(display, window, 1)  # KeyPressMask
    def draw():
        color = 0xff0000 if owner == "alice" else 0x0000ff
        x.XCreateGC.restype = ctypes.c_void_p
        gc = ctypes.c_void_p(x.XCreateGC(display, window, 0, None))
        while True:
            x.XSetWindowBackground(display, window, color)
            x.XClearWindow(display, window)
            # A detailed gradient also exercises noVNC image decoding.
            for i in range(256):
                x.XSetForeground(display, gc, i * 0x010101)
                x.XFillRectangle(display, window, gc, 64 + i, 0, 1, 240)
            x.XFlush(display)
            event = ctypes.create_string_buffer(256)
            x.XWindowEvent(display, window, 1, event)
            key = x.XLookupKeysym(event, 0)
            color = {ord("a"): 0x00ff00, ord("b"): 0xffff00}.get(key, color)
    threading.Thread(target=draw, daemon=True).start()

if sys.argv[1] == "4096":
    for port in (4700, 4740):
        document = http.server.ThreadingHTTPServer(("127.0.0.1", port), Service)
        threading.Thread(target=document.serve_forever, daemon=True).start()
    workspace = Path("/home/agent/workspace")
    (workspace / "uploads").mkdir(exist_ok=True)
    root = workspace / "exports"
    (root / "reports").mkdir(parents=True)
    marker = Path("/pilot/home/marker")
    if marker.is_file():
        (root / "desktop-handoff.txt").write_bytes(marker.read_bytes())
    note = "Rapport 🌍" * 8000
    (root / "reports" / "résumé.txt").write_text(note, encoding="utf-8")
    (workspace / "outside.txt").write_text(note, encoding="utf-8")
    (root / "link.txt").symlink_to("../outside.txt")
    (root / "linked").symlink_to("..")
    os.link(workspace / "outside.txt", root / "hard.txt")
    os.mkfifo(root / "pipe.txt")
server = http.server.ThreadingHTTPServer(("127.0.0.1", int(sys.argv[1])), Service)
server.prompt = None
server.readback = threading.Event()
server.reply = None
server.preview_read = threading.Event()
server.serve_forever()
