import http.server, socketserver, os, sys

ROOT = os.path.dirname(os.path.abspath(__file__))
PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8899


class Handler(http.server.BaseHTTPRequestHandler):
    def _send(self, path, ctype):
        with open(path, "rb") as fh:
            data = fh.read()
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        path = self.path.split("?")[0]
        if path == "/statusbar.js":
            return self._send(os.path.join(ROOT, "..", "statusbar.js"), "application/javascript; charset=utf-8")
        if path.startswith("/thread/"):
            return self._send(os.path.join(ROOT, "mock.html"), "text/html; charset=utf-8")
        self.send_response(404)
        self.end_headers()

    def log_message(self, *args):
        pass


with socketserver.TCPServer(("127.0.0.1", PORT), Handler) as httpd:
    print("serving", PORT, flush=True)
    httpd.serve_forever()
