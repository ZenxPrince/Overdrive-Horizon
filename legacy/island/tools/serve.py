#!/usr/bin/env python3
"""Dev server for the game.

Serves the project statically and accepts screenshot uploads from the in-page
capture harness so that automated visual review can read real PNG files.

  POST /capture   body: {"name": "wide_town", "data": "data:image/png;base64,..."}
                  -> writes captures/<name>.png

  POST /report    body: arbitrary JSON -> appended to captures/report.json

  GET  /captures/ -> normal static listing

Usage:  python3 tools/serve.py [port]
"""

import base64
import json
import os
import sys
import threading
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CAPTURE_DIR = os.path.join(ROOT, "captures")

_lock = threading.Lock()


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=ROOT, **kw)

    # Quieter logs: one line per request, no noisy tracebacks on client aborts.
    def log_message(self, fmt, *args):
        sys.stderr.write("%s\n" % (fmt % args))

    def end_headers(self):
        self.send_header("Cache-Control", "no-store, max-age=0")
        self.send_header("Access-Control-Allow-Origin", "*")
        # Needed if we ever want SharedArrayBuffer / high-res timers.
        super().end_headers()

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Access-Control-Allow-Methods", "POST, GET, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.end_headers()

    def _read_json(self):
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length)
        return json.loads(raw.decode("utf-8"))

    def _json_response(self, obj, code=200):
        payload = json.dumps(obj).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def do_POST(self):
        try:
            if self.path.rstrip("/") == "/capture":
                body = self._read_json()
                name = "".join(
                    c for c in str(body.get("name", "shot"))
                    if c.isalnum() or c in "-_."
                ) or "shot"
                data = body.get("data", "")
                if "," in data:
                    data = data.split(",", 1)[1]
                blob = base64.b64decode(data)
                os.makedirs(CAPTURE_DIR, exist_ok=True)
                path = os.path.join(CAPTURE_DIR, name + ".png")
                with _lock:
                    with open(path, "wb") as fh:
                        fh.write(blob)
                self._json_response({"ok": True, "path": path, "bytes": len(blob)})
                return

            if self.path.rstrip("/") == "/report":
                body = self._read_json()
                os.makedirs(CAPTURE_DIR, exist_ok=True)
                # Parallel agents each write their own report file.
                stem = "".join(
                    c for c in str(body.get("name", "report"))
                    if c.isalnum() or c in "-_."
                ) or "report"
                path = os.path.join(CAPTURE_DIR, stem + ".report.json")
                with _lock:
                    with open(path, "w") as fh:
                        json.dump(body, fh, indent=2)
                self._json_response({"ok": True, "path": path})
                return

            self._json_response({"ok": False, "error": "unknown endpoint"}, 404)
        except Exception as exc:  # noqa: BLE001 - dev tool, report and continue
            self._json_response({"ok": False, "error": repr(exc)}, 500)


def main():
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8099
    os.makedirs(CAPTURE_DIR, exist_ok=True)
    srv = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    srv.daemon_threads = True
    print("serving %s on http://127.0.0.1:%d" % (ROOT, port), flush=True)
    srv.serve_forever()


if __name__ == "__main__":
    main()
