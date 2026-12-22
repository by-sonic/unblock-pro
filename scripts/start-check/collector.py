"""TEMPORARY, test branch only. Takes result files from the VM over HTTP PUT."""
import http.server
import pathlib
import sys

target = pathlib.Path(sys.argv[1])
NAMES = {'setup.txt', 'host.txt', 'result.json'}


class Handler(http.server.BaseHTTPRequestHandler):
    def do_PUT(self):
        name = self.path.lstrip('/')
        body = self.rfile.read(int(self.headers.get('Content-Length', 0)))
        if name not in NAMES:
            self.send_error(404)
            return
        (target / name).write_bytes(body)
        self.send_response(204)
        self.end_headers()

    def log_message(self, *args):
        pass


http.server.ThreadingHTTPServer((sys.argv[2], 8099), Handler).serve_forever()
