#!/usr/bin/env python3
"""注视荧光笔 (Gaze Highlighter) 本地服务器。

只用 Python 3 标准库，不需要安装任何依赖。

  python server.py            # 打开 http://localhost:8000
  python server.py 8080       # 换端口

它做三件事：
1. 提供网页文件。
2. /proxy：把浏览器发来的模型请求转发给你填的 API 地址（避免浏览器跨域限制），
   支持流式返回。API key 只在请求头里经过，不写入磁盘、不打印。
3. 外接眼动仪：在 UDP 端口（默认 8765）接收注视坐标，
   通过 /gaze-stream 推给网页。格式见 README 和 tobii_bridge.py。
"""
import json
import os
import socket
import sys
import threading
import queue
import urllib.request
import urllib.error
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler

ROOT = os.path.dirname(os.path.abspath(__file__))
PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8000
GAZE_UDP_PORT = int(os.environ.get("GAZE_UDP_PORT", "8765"))
MODEL_BASE = os.environ.get("GH_MODEL_BASE", "").rstrip("/")
MODEL_KEY = os.environ.get("GH_MODEL_KEY", "")
MODEL_NAME = os.environ.get("GH_MODEL_NAME", "Qwen2.5-32B-Instruct")

# 转发时保留的请求头（小写）
FORWARD_HEADERS = {
    "authorization", "x-api-key", "anthropic-version", "content-type",
    "anthropic-beta", "api-key",
}

_gaze_clients = []          # 每个 SSE 连接一个队列
_gaze_lock = threading.Lock()


def udp_gaze_listener():
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        sock.bind(("127.0.0.1", GAZE_UDP_PORT))
    except OSError as e:
        print(f"[眼动] UDP {GAZE_UDP_PORT} 端口不可用，外接眼动仪功能关闭：{e}")
        return
    print(f"[眼动] 在 UDP 127.0.0.1:{GAZE_UDP_PORT} 等待外接眼动仪数据")
    while True:
        data, _ = sock.recvfrom(4096)
        line = data.decode("utf-8", "ignore").strip()
        if not line:
            continue
        with _gaze_lock:
            for q in list(_gaze_clients):
                try:
                    q.put_nowait(line)
                except queue.Full:
                    pass


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=ROOT, **kw)

    def log_message(self, fmt, *args):
        # 只打印路径和状态，不打印请求头
        if "/gaze-stream" in self.path:
            return
        sys.stderr.write("%s %s\n" % (self.command, fmt % args))

    def end_headers(self):
        if self.path.endswith((".html", ".js", ".css")) or self.path == "/":
            self.send_header("Cache-Control", "no-store")
        super().end_headers()

    # ---------- 外接眼动仪 -> 网页 ----------
    def do_GET(self):
        if self.path == "/runtime-config":
            data = json.dumps({"base": MODEL_BASE, "model": MODEL_NAME,
                               "stream": True, "contextWindow": 12288,
                               "serverKey": bool(MODEL_KEY)}, ensure_ascii=False).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(data)
            return
        if self.path.startswith("/gaze-stream"):
            q = queue.Queue(maxsize=200)
            with _gaze_lock:
                _gaze_clients.append(q)
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-cache")
            self.end_headers()
            try:
                self.wfile.write(b": connected\n\n")
                self.wfile.flush()
                while True:
                    try:
                        line = q.get(timeout=15)
                        self.wfile.write(b"data: " + line.encode() + b"\n\n")
                    except queue.Empty:
                        self.wfile.write(b": ping\n\n")
                    self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError, OSError):
                pass
            finally:
                with _gaze_lock:
                    if q in _gaze_clients:
                        _gaze_clients.remove(q)
            return
        return super().do_GET()

    # ---------- 模型请求转发 ----------
    def do_POST(self):
        if not self.path.startswith("/proxy"):
            self.send_error(404)
            return
        target = self.headers.get("X-Target-URL", "")
        if not target.startswith(("http://", "https://")):
            self._json_error(400, "缺少或错误的 X-Target-URL")
            return
        length = int(self.headers.get("Content-Length", "0") or 0)
        body = self.rfile.read(length) if length else b""
        headers = {k: v for k, v in self.headers.items() if k.lower() in FORWARD_HEADERS}
        if MODEL_KEY and MODEL_BASE and target == MODEL_BASE + "/chat/completions":
            headers = {k: v for k, v in headers.items() if k.lower() != "authorization"}
            headers["Authorization"] = "Bearer " + MODEL_KEY
        req = urllib.request.Request(target, data=body, headers=headers, method="POST")
        try:
            resp = urllib.request.urlopen(req, timeout=600)
        except urllib.error.HTTPError as e:
            data = e.read()
            self.send_response(e.code)
            self.send_header("Content-Type", e.headers.get("Content-Type", "application/json"))
            self.end_headers()
            self.wfile.write(data)
            return
        except Exception as e:  # 网络错误、地址错误
            self._json_error(502, f"无法连接模型服务：{type(e).__name__}: {e}")
            return
        self.send_response(resp.status)
        self.send_header("Content-Type", resp.headers.get("Content-Type", "application/octet-stream"))
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        try:
            while True:
                chunk = resp.read1(65536) if hasattr(resp, "read1") else resp.read(1024)
                if not chunk:
                    break
                self.wfile.write(chunk)
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            pass
        finally:
            resp.close()

    def _json_error(self, code, msg):
        data = json.dumps({"error": {"message": msg}}, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.end_headers()
        self.wfile.write(data)


def main():
    threading.Thread(target=udp_gaze_listener, daemon=True).start()
    srv = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    srv.daemon_threads = True
    print(f"注视荧光笔已启动：在浏览器打开 http://localhost:{PORT}   （Ctrl+C 退出）")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print("\n已退出")


if __name__ == "__main__":
    main()
