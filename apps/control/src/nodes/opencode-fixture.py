"""Real OpenCode with a disposable loopback model and no external network."""
import base64
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import sys
import threading
from urllib.request import Request, urlopen
from uuid import uuid4


def serve():
    workspace = Path("/home/agent/workspace")
    (workspace / "exports").mkdir(parents=True, exist_ok=True)
    os.chdir(workspace)
    config = {
        "enabled_providers": ["local"],
        "model": "local/test",
        "small_model": "local/test",
        "provider": {"local": {
            "npm": "@ai-sdk/openai-compatible",
            "name": "local",
            "options": {"baseURL": "http://127.0.0.1:8765/v1", "apiKey": "dummy"},
            "models": {"test": {"name": "test"}},
        }},
    }
    os.environ.update(
        OPENCODE_CONFIG_CONTENT=json.dumps(config),
        OPENCODE_SERVER_PASSWORD="fixture",
        OPENCODE_DISABLE_AUTOUPDATE="1",
        OPENCODE_DISABLE_MODELS_FETCH="1",
        OPENCODE_DISABLE_DEFAULT_PLUGINS="1",
    )
    os.execlp("opencode", "opencode", "serve", "--hostname", "127.0.0.1", "--port", "4096")


def receives_history(messages, expected):
    # Allow system instructions and either representation of text parts.
    turns = [row for row in messages if row["role"] in ("user", "assistant")]
    if len(turns) != len(expected):
        return False
    for row, (role, text) in zip(turns, expected):
        content = row["content"]
        if isinstance(content, list):
            content = "".join(p["text"] for p in content if p["type"] == "text")
        if row["role"] != role or not text or text not in content:
            return False
    return True


class Model(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        if self.path != "/v1/chat/completions":
            return self.send_error(404)
        body = json.loads(self.rfile.read(int(self.headers["content-length"])))
        if body["model"] != "test" or not body.get("stream"):
            return self.send_error(400)
        # Ancillary requests (such as title generation) cannot produce the
        # unique reply that proves the main model received the prior turns.
        answer = "Other"
        if receives_history(body["messages"], self.server.expected):
            answer = self.server.answer
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for delta, finish in [({"role": "assistant", "content": answer}, None), ({}, "stop")]:
            chunk = {
                "id": "chatcmpl-local",
                "object": "chat.completion.chunk",
                "model": "test",
                "created": 1234,
                "choices": [{"index": 0, "delta": delta, "finish_reason": finish}],
            }
            self.wfile.write(("data: " + json.dumps(chunk) + "\n\n").encode())
        self.wfile.write(b"data: [DONE]\n\n")


def request(path, data=None):
    headers = {
        "Authorization": "Basic " + base64.b64encode(b"opencode:fixture").decode(),
        "Content-Type": "application/json",
    }
    payload = json.dumps(data).encode() if data is not None else None
    req = Request("http://127.0.0.1:4096" + path, data=payload, headers=headers)
    with urlopen(req, timeout=30) as response:
        return json.load(response)


def visible_text(row, role, thread):
    info = row["info"]
    if info["role"] != role or info["sessionID"] != thread or info.get("error") is not None:
        raise ValueError()
    if role == "assistant" and (info.get("finish") != "stop" or not info["time"]["completed"]):
        raise ValueError()
    text, = [p["text"] for p in row["parts"] if p["type"] == "text"
             and not p.get("synthetic") and not p.get("ignored")]
    return text


def send(thread):
    followup = bool(thread)
    if not thread:
        thread = request("/session", {"title": "Transfer"})["id"]
    if not re.fullmatch(r"ses_[a-zA-Z0-9_-]{1,128}", thread):
        raise ValueError()
    path = "/session/" + thread + "/message"
    before = request(path)
    if len(before) != (2 if followup else 0):
        raise ValueError()
    text, answer = str(uuid4()), str(uuid4())
    expected = [(role, visible_text(row, role, thread))
                for row, role in zip(before, ("user", "assistant"))]
    with ThreadingHTTPServer(("127.0.0.1", 8765), Model) as server:
        server.expected = expected + [("user", text)]
        server.answer = answer
        threading.Thread(target=server.serve_forever, daemon=True).start()
        reply = request(path, {
            "parts": [{"type": "text", "text": text}],
            "model": {"providerID": "local", "modelID": "test"},
        })
    after = request(path)
    if (len(after) != len(before) + 2 or after[:-2] != before
            or after[-1]["info"]["id"] != reply["info"]["id"]
            or after[-1]["info"]["parentID"] != after[-2]["info"]["id"]
            or visible_text(after[-2], "user", thread) != text
            or visible_text(after[-1], "assistant", thread) != answer):
        raise ValueError()
    print(thread)


if sys.argv[1] == "send":
    send(sys.argv[2])
else:
    serve()
