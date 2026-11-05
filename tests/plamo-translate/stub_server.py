#!/usr/bin/env python3
import argparse
import json
import os
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote


def read_json(path, default):
    if not path:
        return default
    try:
        return json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return default


def append_json(path, value, lock):
    if not path:
        return
    with lock:
        target = Path(path)
        try:
            values = json.loads(target.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            values = []
        values.append(value)
        target.write_text(json.dumps(values, ensure_ascii=False), encoding="utf-8")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, required=True)
    parser.add_argument("--control")
    parser.add_argument("--requests-log")
    parser.add_argument("--downloads-log")
    parser.add_argument("--fixture-dir")
    args = parser.parse_args()
    state = {"health_count": 0, "lock": threading.Lock()}

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, _format, *_args):
            return

        def send_bytes(self, status, body, content_type="application/json"):
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            try:
                self.wfile.write(body)
            except (BrokenPipeError, ConnectionResetError):
                pass

        def send_json(self, status, value):
            self.send_bytes(status, json.dumps(value).encode("utf-8"))

        def send_stream(self, status, events, prefix, delay):
            self.send_response(status)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-cache")
            self.send_header("Connection", "close")
            self.end_headers()
            self.close_connection = True

            lines = [(line, False) for line in prefix] + [(event, True) for event in events]
            for index, (value, is_data) in enumerate(lines):
                if index and delay > 0:
                    time.sleep(delay)
                line = f"data: {value}" if is_data else str(value)
                try:
                    self.wfile.write(f"{line}\n\n".encode("utf-8"))
                    self.wfile.flush()
                except (BrokenPipeError, ConnectionAbortedError, ConnectionResetError):
                    break

        def do_GET(self):
            control = read_json(args.control, {})
            if self.path == "/health":
                with state["lock"]:
                    state["health_count"] += 1
                    health_count = state["health_count"]
                if control.get("health_hang"):
                    time.sleep(float(control.get("hang_seconds", 10)))
                    return
                if health_count <= int(control.get("health_503", 0)):
                    self.send_json(503, {"status": "loading"})
                    return
                status = int(control.get("health_status", 200))
                self.send_json(status, {"status": "ok" if status == 200 else "loading"})
                return

            if self.path == "/v1/models":
                status = int(control.get("models_status", 200))
                value = control.get("models_body", {"data": [{"id": "plamo-3-translate"}]})
                if isinstance(value, str):
                    self.send_bytes(status, value.encode("utf-8"))
                else:
                    self.send_json(status, value)
                return

            if self.path.startswith("/resolve/"):
                filename = unquote(self.path.rsplit("/", 1)[-1])
                append_json(args.downloads_log, self.path, state["lock"])
                status = int(control.get("download_status", {}).get(filename, 200))
                if status != 200:
                    self.send_json(status, {"error": {"message": "fixture download failed"}})
                    return
                override = control.get("download_override", {}).get(filename)
                if override is not None:
                    body = str(override).encode("utf-8")
                elif args.fixture_dir:
                    fixture = Path(args.fixture_dir) / filename
                    try:
                        body = fixture.read_bytes()
                    except OSError:
                        self.send_json(404, {"error": {"message": "fixture not found"}})
                        return
                else:
                    self.send_json(404, {"error": {"message": "fixture not found"}})
                    return
                self.send_bytes(200, body, "application/octet-stream")
                return

            self.send_json(404, {"error": {"message": "not found"}})

        def do_POST(self):
            body = self.rfile.read(int(self.headers.get("Content-Length", "0")))
            try:
                value = json.loads(body)
            except json.JSONDecodeError:
                value = {"raw": body.decode("utf-8", errors="replace")}
            append_json(args.requests_log, value, state["lock"])
            control = read_json(args.control, {})
            status = int(control.get("chat_status", 200))
            if "chat_stream" in control:
                stream = control["chat_stream"]
                self.send_stream(
                    status,
                    stream,
                    control.get("chat_stream_prefix", []),
                    float(control.get("chat_stream_delay", 0)),
                )
                return
            raw = control.get("chat_raw")
            if raw is not None:
                self.send_bytes(status, str(raw).encode("utf-8"))
                return
            response = control.get("chat_body")
            if response is None:
                response = {
                    "choices": [
                        {
                            "message": {"content": control.get("translation", "The meeting is on Monday.")},
                            "finish_reason": control.get("finish_reason", "stop"),
                        }
                    ]
                }
            if isinstance(response, str):
                self.send_bytes(status, response.encode("utf-8"))
            else:
                self.send_json(status, response)

    server = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    server.daemon_threads = True
    server.serve_forever(poll_interval=0.1)


if __name__ == "__main__":
    main()
