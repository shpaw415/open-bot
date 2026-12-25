"""Run the image's own websockify against disposable binary loopback peers."""
import subprocess
import socket
import socketserver
import threading
import time


class Peer(socketserver.BaseRequestHandler):
    def handle(self):
        if self.server.server_address[1] == 5902:
            self.request.sendall(b"RFB 003.008\n")
            while True:
                data = self.request.recv(65536)
                if not data:
                    break
                self.request.sendall(data)
        else:
            data = self.request.recv(3, socket.MSG_WAITALL)
            self.request.sendall(data)
            time.sleep(0.1)


import os

if os.environ.get("TEST_X11"):
    for _ in range(100):
        if os.path.exists("/tmp/.X11-unix/X2"):
            break
        time.sleep(0.05)
    subprocess.Popen(["x11vnc", "-display", ":2", "-localhost", "-rfbport", "5902",
                      "-forever", "-nopw", "-noxdamage", "-noshm", "-nocursorshape"])

for port in (() if os.environ.get("TEST_X11") else (5902, 5903)):
    server = socketserver.ThreadingTCPServer(("127.0.0.1", port), Peer)
    threading.Thread(target=server.serve_forever, daemon=True).start()
with open("/tmp/tokens", "w") as tokens:
    tokens.write("ses_demo: 127.0.0.1:5902\nraw: 127.0.0.1:5903\n")
subprocess.run(["/usr/bin/websockify", "--web=/usr/share/novnc",
         "--token-plugin", "TokenFile", "--token-source", "/tmp/tokens", "6080"], check=True)
