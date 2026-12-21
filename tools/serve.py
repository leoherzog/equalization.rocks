#!/usr/bin/env python3
"""Session dev server: static files with cross-origin isolation headers.

Serves the repository root (the parent of tools/, or --root) on http://localhost:PORT/ with
  Cross-Origin-Opener-Policy: same-origin
  Cross-Origin-Embedder-Policy: credentialless   (or require-corp, or none via --coep)
  Cache-Control: no-cache                        (revalidate: Last-Modified -> 304)
so that self.crossOriginIsolated === true (SharedArrayBuffer, multithreaded WASM, precise timers).
localhost is a secure context, which WebGPU, OPFS, Web MIDI, WebHID, WebUSB and Web Bluetooth
require. No Permissions-Policy header is sent: the defaults ('self') are what Session needs.

Read-only mounts (no directory listing, hidden names refused):
  /_models/     --models-dir DIR     (filled by tools/fetch-models.py)
  /_testsongs/  --testsongs-dir DIR  (filled by tools/make-test-song.py)
  /_refdata/    --refdata-dir DIR    (reference fixtures)

Every request path is percent-decoded first; a '.' or '..' segment, a backslash or a NUL byte
anywhere in it is answered with 400. Range requests are ignored on purpose: every file is sent
whole with 200 (the model cache's 200-restart path relies on that).

Usage: python3 tools/serve.py [--port 8642] [--bind 127.0.0.1] [--root DIR]
         [--coep credentialless|require-corp|none] [--models-dir DIR] [--testsongs-dir DIR]
         [--refdata-dir DIR] [--quiet] [--exit-on-stdin-eof]
The first line on stdout is always `PORT <n>` (useful with --port 0, which picks a free port).

Based on the dev server in docs/research/runtime-libs.md §5 (this project's own code).
"""
import argparse
import email.utils
import functools
import http.server
import os
import sys
import threading
import urllib.parse

DEFAULT_PORT = 8642  # DEV_PORT in js/contracts/constants.js
HERE = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.dirname(HERE)

# Explicit MIME types: browsers refuse module scripts that are not served as JavaScript,
# and WebAssembly.compileStreaming/instantiateStreaming require application/wasm.
MIME_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json",
    ".map": "application/json",
    ".webmanifest": "application/manifest+json",
    ".wasm": "application/wasm",
    ".onnx": "application/octet-stream",
    ".data": "application/octet-stream",
    ".bin": "application/octet-stream",
    ".f32": "application/octet-stream",
    ".s16": "application/octet-stream",
    ".wav": "audio/wav",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".ico": "image/x-icon",
    ".txt": "text/plain; charset=utf-8",
    ".md": "text/markdown; charset=utf-8",
}

MOUNT_NAMES = ("_models", "_testsongs", "_refdata")


class BadPath(Exception):
    """The request path is malformed or tries to leave its directory (answered with 400)."""


def decode_path(raw):
    """Percent-decode the path part of a request target and reject traversal tricks.

    Returns the decoded absolute path (always starting with '/'). Raises BadPath for a '.' or
    '..' segment, a backslash or a NUL anywhere after decoding, and for non-UTF-8 escapes.
    """
    path = raw.split("?", 1)[0].split("#", 1)[0]
    if not path.startswith("/"):
        raise BadPath("path must start with /")
    try:
        decoded = urllib.parse.unquote(path, encoding="utf-8", errors="strict")
    except UnicodeDecodeError as e:
        raise BadPath("bad percent-encoding") from e
    if "\\" in decoded or "\x00" in decoded:
        raise BadPath("backslash or NUL in path")
    if any(seg in (".", "..") for seg in decoded.split("/")):
        raise BadPath("dot segment in path")
    return decoded


def resolve_mount(mount_dir, rel):
    """Map `rel` (decoded, below the mount prefix) to a regular file inside mount_dir, or None.

    Directories, hidden names (leading '.'), empty segments and anything whose real path leaves
    the mount (for example through a symlink) resolve to None, which the caller answers with 404.
    """
    if mount_dir is None or not rel:
        return None
    parts = rel.split("/")
    if any(not p or p.startswith(".") for p in parts):
        return None
    root = os.path.realpath(mount_dir)
    real = os.path.realpath(os.path.join(root, *parts))
    if os.path.commonpath([root, real]) != root or real == root:
        return None
    return real if os.path.isfile(real) else None


class IsolatedHandler(http.server.SimpleHTTPRequestHandler):
    protocol_version = "HTTP/1.1"  # keep-alive: many small ES modules load faster
    extensions_map = {**http.server.SimpleHTTPRequestHandler.extensions_map, **MIME_TYPES}
    coep = "credentialless"
    mounts = {name: None for name in MOUNT_NAMES}
    quiet = False

    def end_headers(self):
        if self.coep != "none":
            self.send_header("Cross-Origin-Opener-Policy", "same-origin")
            self.send_header("Cross-Origin-Embedder-Policy", self.coep)
        # Revalidate every time (Last-Modified -> 304), so edits show up on reload.
        self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def log_message(self, format, *args):
        if not self.quiet:
            super().log_message(format, *args)

    def log_error(self, format, *args):
        # Errors are logged even with --quiet.
        sys.stderr.write("%s - - [%s] %s\n" % (self.address_string(), self.log_date_time_string(), format % args))

    def send_head(self):
        # No Range support, by design: drop the header so every answer is a full 200.
        del self.headers["Range"]
        try:
            decoded = decode_path(self.path)
        except BadPath as e:
            self.send_error(400, f"Bad request path ({e})")
            return None
        segs = decoded.split("/")
        # Hidden names are never served, anywhere: the repository root holds .dev.vars (the npm token) and .git/.
        if any(seg.startswith(".") for seg in segs):
            self.send_error(404, "File not found")
            return None
        if len(segs) > 1 and segs[1] in MOUNT_NAMES:
            name = segs[1]
            real = resolve_mount(self.mounts.get(name), "/".join(segs[2:]))
            if real is None:
                self.send_error(404, "File not found")
                return None
            return self.send_file(real)
        return super().send_head()

    def send_file(self, real):
        """200 (or 304) for one regular file; mirrors SimpleHTTPRequestHandler.send_head."""
        try:
            f = open(real, "rb")
        except OSError:
            self.send_error(404, "File not found")
            return None
        try:
            fs = os.fstat(f.fileno())
            ims = self.headers.get("If-Modified-Since")
            if ims and "If-None-Match" not in self.headers:
                try:
                    since = email.utils.parsedate_to_datetime(ims)
                except (TypeError, IndexError, OverflowError, ValueError):
                    since = None
                if since is not None and since.tzinfo is not None and int(fs.st_mtime) <= since.timestamp():
                    self.send_response(304)
                    self.end_headers()
                    f.close()
                    return None
            self.send_response(200)
            self.send_header("Content-type", self.guess_type(real))
            self.send_header("Content-Length", str(fs.st_size))
            self.send_header("Last-Modified", self.date_time_string(fs.st_mtime))
            self.end_headers()
            return f
        except Exception:
            f.close()
            raise


class Server(http.server.ThreadingHTTPServer):
    # socketserver's default listen backlog is 5. A page that loads many modules opens up to 6 connections at
    # once (more after 404s, which close their connection), and on macOS a full backlog resets the extra
    # connections (net::ERR_CONNECTION_RESET). 128 is macOS's default kern.ipc.somaxconn.
    request_queue_size = 128


def existing_dir(value):
    path = os.path.abspath(value)
    if not os.path.isdir(path):
        raise argparse.ArgumentTypeError(f"not a directory: {value}")
    return path


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--port", type=int, default=DEFAULT_PORT, help="0 picks a free port (default %(default)s)")
    parser.add_argument("--bind", default="127.0.0.1")
    parser.add_argument("--root", type=existing_dir, default=REPO_ROOT)
    parser.add_argument("--coep", choices=["credentialless", "require-corp", "none"], default="credentialless",
                        help="'none' omits COOP and COEP (for the browser-gate test)")
    parser.add_argument("--models-dir", type=existing_dir, help="mount DIR read-only at /_models/")
    parser.add_argument("--testsongs-dir", type=existing_dir, help="mount DIR read-only at /_testsongs/")
    parser.add_argument("--refdata-dir", type=existing_dir, help="mount DIR read-only at /_refdata/")
    parser.add_argument("--quiet", action="store_true", help="do not log every request (errors still go to stderr)")
    parser.add_argument("--exit-on-stdin-eof", action="store_true",
                        help="stop when stdin closes (so a test runner's server never outlives it)")
    args = parser.parse_args(argv)

    IsolatedHandler.coep = args.coep
    IsolatedHandler.quiet = args.quiet
    IsolatedHandler.mounts = {"_models": args.models_dir, "_testsongs": args.testsongs_dir, "_refdata": args.refdata_dir}
    handler = functools.partial(IsolatedHandler, directory=args.root)

    try:
        httpd = Server((args.bind, args.port), handler)
    except OSError as e:
        print(f"error: cannot listen on {args.bind}:{args.port}: {e.strerror or e}", file=sys.stderr, flush=True)
        return 1
    with httpd:
        port = httpd.server_address[1]
        print(f"PORT {port}", flush=True)
        host = "localhost" if args.bind in ("127.0.0.1", "localhost") else args.bind
        mounts = ", ".join(f"/{k}/ -> {v}" for k, v in IsolatedHandler.mounts.items() if v) or "none"
        print(f"Serving {args.root} at http://{host}:{port}/ (COEP {args.coep}; mounts: {mounts})",
              file=sys.stderr, flush=True)

        if args.exit_on_stdin_eof:
            def watch_stdin():
                try:
                    while sys.stdin.buffer.read(4096):
                        pass
                except (OSError, ValueError):
                    pass
                httpd.shutdown()

            threading.Thread(target=watch_stdin, name="stdin-watch", daemon=True).start()

        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            print("\nStopped.", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
