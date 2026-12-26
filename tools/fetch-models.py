#!/usr/bin/env python3
"""Download the pinned models of js/contracts/models.json into a local mirror.

Run it isolated, because it handles downloaded data:

    python3 -I tools/fetch-models.py --dest $S/models [--only id,...] [--with-full] [--check]

Layout: DEST/<repo>@<rev>/<file> (the same path as localModelPath() in js/contracts/models.js),
which tools/serve.py --models-dir DEST serves under /_models/. The mirror also gets ONNX Runtime's
WebAssembly binaries (id `ortwasm`, and `ortwasm-plain` for the plain build, pinned in
js/contracts/ort-wasm.json) at DEST/<package>@<version>/<file>, the paths js/util/ort.js loads with
`?models=local`; they are downloaded from the first URL of their pin (jsDelivr) instead of Hugging Face.

- Each file is downloaded from https://huggingface.co/<repo>/resolve/<rev>/<file> into its own
  staging directory DEST/.partial/<id>-<sha256 prefix>/, which is created new and empty and holds
  nothing but the partial file. The size and the SHA-256 are checked there; only then is the file
  moved to its final path. A file that fails the check never reaches the mirror.
- Resumable: an interrupted download leaves the partial file in its staging directory, and the
  next run continues it with `Range: bytes=<have>-` (a 206 appends; any other answer restarts
  from zero). A resumed file that fails the SHA-256 check is retried once from scratch.
- Idempotent: a file already in the mirror with the pinned size and SHA-256 is not downloaded
  again. A file with the wrong size or hash is replaced.
- `htdemucs6s_full` (285 MB) is skipped unless --with-full is given.
- --check verifies the mirror without any network access (exit 1 if a file is missing or wrong).

Exit codes: 0 success, 1 a download or check failed, 2 usage error.
"""
import argparse
import hashlib
import json
import os
import re
import shutil
import ssl
import sys
import time
import urllib.error
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.dirname(HERE)
REGISTRY = os.path.join(REPO_ROOT, "js", "contracts", "models.json")
ORT_WASM = os.path.join(REPO_ROOT, "js", "contracts", "ort-wasm.json")
FULL_ONLY = {"htdemucs6s_full"}
CHUNK = 1 << 20
ATTEMPTS = 4          # network attempts per file (each one resumes what the previous got)
TIMEOUT_S = 60        # socket timeout per read
USER_AGENT = "session-fetch-models/1"

RE_REPO = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*/[A-Za-z0-9][A-Za-z0-9._-]*$")
RE_REV = re.compile(r"^[0-9a-f]{40}$")
RE_FILE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")
RE_SHA = re.compile(r"^[0-9a-f]{64}$")
RE_PACKAGE = re.compile(r"^[a-z0-9][a-z0-9._-]*$")
RE_VERSION = re.compile(r"^[0-9]+\.[0-9]+\.[0-9]+$")


class FetchError(Exception):
    pass


class HttpsOnlyRedirect(urllib.request.HTTPRedirectHandler):
    """Follow redirects (Hugging Face answers 302 to its CDN) but never to plain http."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if not newurl.lower().startswith("https://"):
            raise FetchError(f"refusing redirect to non-https URL ({code})")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


# Well-known system CA bundles, used when this Python has no CA store of its own (the python.org
# macOS build ships none until "Install Certificates.command" is run). SSL_CERT_FILE still wins.
SYSTEM_CA_BUNDLES = (
    "/etc/ssl/cert.pem",                    # macOS, Alpine, Arch
    "/etc/ssl/certs/ca-certificates.crt",   # Debian, Ubuntu
    "/etc/pki/tls/certs/ca-bundle.crt",     # Fedora, RHEL
)


def tls_context():
    """A verifying TLS context; never one that skips certificate checks."""
    ctx = ssl.create_default_context()
    if not ctx.cert_store_stats().get("x509_ca"):
        for bundle in SYSTEM_CA_BUNDLES:
            if os.path.isfile(bundle):
                ctx.load_verify_locations(cafile=bundle)
                break
    return ctx


OPENER = urllib.request.build_opener(urllib.request.HTTPSHandler(context=tls_context()), HttpsOnlyRedirect())


def log(msg):
    print(msg, file=sys.stderr, flush=True)


def load_registry(path=REGISTRY):
    """Read models.json and validate every field this script turns into a path or URL."""
    with open(path, "r", encoding="utf-8") as f:
        data = json.load(f)
    if not isinstance(data, dict) or not data:
        raise FetchError(f"{path}: expected a non-empty object keyed by model id")
    for mid, spec in data.items():
        where = f"{path}: {mid}"
        if not re.match(r"^[a-z0-9_]+$", mid):
            raise FetchError(f"{where}: bad id")
        for key, rx in (("repo", RE_REPO), ("rev", RE_REV), ("file", RE_FILE), ("sha256", RE_SHA)):
            val = spec.get(key)
            if not isinstance(val, str) or not rx.match(val) or ".." in val:
                raise FetchError(f"{where}: bad {key!r}: {val!r}")
        if not isinstance(spec.get("bytes"), int) or spec["bytes"] <= 0:
            raise FetchError(f"{where}: bad 'bytes'")
    return data


def load_ort_wasm(path=ORT_WASM):
    """Read ort-wasm.json as mirror entries: {id: {file, bytes, sha256, path, url}}."""
    with open(path, "r", encoding="utf-8") as f:
        pin = json.load(f)
    plain = {**pin, **pin["builds"]["wasm"]}
    return {"ortwasm": ort_wasm_entry(path, pin), "ortwasm-plain": ort_wasm_entry(path, plain)}


def ort_wasm_entry(where, pin):
    """One pinned binary as a mirror entry, every field validated."""
    for key, rx in (("package", RE_PACKAGE), ("version", RE_VERSION), ("file", RE_FILE), ("sha256", RE_SHA)):
        val = pin.get(key)
        if not isinstance(val, str) or not rx.match(val) or ".." in val:
            raise FetchError(f"{where}: bad {key!r}: {val!r}")
    if not isinstance(pin.get("bytes"), int) or pin["bytes"] <= 0:
        raise FetchError(f"{where}: bad 'bytes'")
    url = f"https://cdn.jsdelivr.net/npm/{pin['package']}@{pin['version']}/dist/{pin['file']}"
    if not isinstance(pin.get("urls"), list) or not pin["urls"] or pin["urls"][0] != url:
        raise FetchError(f"{where}: the first URL must be {url}")
    return {
        "file": pin["file"], "bytes": pin["bytes"], "sha256": pin["sha256"],
        "path": f"{pin['package']}@{pin['version']}/{pin['file']}", "url": url,
    }


def local_path(spec):
    """<repo>@<rev>/<file>, as localModelPath() in js/contracts/models.js (ORT's binary: its own path)."""
    return spec.get("path") or f"{spec['repo']}@{spec['rev']}/{spec['file']}"


def source_url(spec):
    return spec.get("url") or f"https://huggingface.co/{spec['repo']}/resolve/{spec['rev']}/{spec['file']}"


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while True:
            b = f.read(CHUNK)
            if not b:
                break
            h.update(b)
    return h.hexdigest()


def verify(path, spec):
    """None when the file has the pinned size and SHA-256, else a reason string."""
    try:
        size = os.path.getsize(path)
    except OSError:
        return "missing"
    if size != spec["bytes"]:
        return f"size {size} != {spec['bytes']}"
    digest = sha256_file(path)
    if digest != spec["sha256"]:
        return f"sha256 {digest} != {spec['sha256']}"
    return None


def human(n):
    return f"{n / 1e6:.1f} MB" if n >= 1e5 else f"{n} B"


def stream_into(url, part, total, label):
    """Download url into `part`, resuming from its current size. Returns bytes received."""
    have = os.path.getsize(part) if os.path.exists(part) else 0
    if have > total:
        os.truncate(part, 0)
        have = 0
    if have == total:
        return 0
    headers = {"User-Agent": USER_AGENT}
    if have:
        headers["Range"] = f"bytes={have}-"
    req = urllib.request.Request(url, headers=headers)
    with OPENER.open(req, timeout=TIMEOUT_S) as resp:
        status = resp.status
        if have and status == 206:
            m = re.match(r"^bytes (\d+)-(\d+)/(\d+|\*)$", resp.headers.get("Content-Range", ""))
            if not m or int(m.group(1)) != have or (m.group(3) != "*" and int(m.group(3)) != total):
                raise FetchError(f"{label}: bad Content-Range on resume: {resp.headers.get('Content-Range')!r}")
            mode = "ab"
            log(f"  resuming at {human(have)}")
        elif status == 200:
            if have:
                log("  server ignored Range: restarting from 0")
            have = 0
            mode = "wb"
        else:
            raise FetchError(f"{label}: unexpected HTTP {status}")
        got = 0
        last = time.monotonic()
        with open(part, mode) as f:
            while True:
                b = resp.read(CHUNK)
                if not b:
                    break
                f.write(b)
                got += len(b)
                if have + got > total:
                    raise FetchError(f"{label}: server sent more than the pinned {total} bytes")
                now = time.monotonic()
                if now - last >= 5:
                    log(f"  {human(have + got)} / {human(total)}")
                    last = now
    return got


def fetch_one(mid, spec, dest):
    """Ensure DEST/<local_path> holds the pinned file.

    Returns None when the file was already present, else the number of bytes received in this run
    (0 is possible when an earlier run had finished the transfer but not the move)."""
    final = os.path.join(dest, *local_path(spec).split("/"))
    if os.path.exists(final):
        why = verify(final, spec)
        if why is None:
            log(f"{mid}: ok (already present, {human(spec['bytes'])}, sha256 verified)")
            return None
        log(f"{mid}: existing file rejected ({why}); downloading again")

    stage = os.path.join(dest, ".partial", f"{mid}-{spec['sha256'][:16]}")
    part = os.path.join(stage, spec["file"] + ".part")
    if os.path.isdir(stage):
        extra = [n for n in os.listdir(stage) if n != os.path.basename(part)]
        if extra:  # only ever holds our own partial file; anything else means start clean
            shutil.rmtree(stage)
    if not os.path.isdir(stage):
        os.makedirs(stage)  # new, empty staging directory for this download

    url = source_url(spec)
    log(f"{mid}: {url}")
    downloaded = 0
    resumed = os.path.exists(part) and os.path.getsize(part) > 0
    clean_retry_left = 1
    attempt = 0
    while True:
        attempt += 1
        try:
            downloaded += stream_into(url, part, spec["bytes"], mid)
        except (urllib.error.URLError, OSError, TimeoutError, FetchError) as e:
            if isinstance(e, urllib.error.HTTPError) and e.code in (400, 401, 403, 404, 410):
                raise FetchError(f"{mid}: HTTP {e.code} from {url}") from e
            if isinstance(e, urllib.error.HTTPError) and e.code == 416 and os.path.exists(part):
                os.truncate(part, 0)  # the partial file does not fit the remote one: start over
            if attempt >= ATTEMPTS:
                raise FetchError(f"{mid}: download failed after {attempt} attempts: {e}") from e
            log(f"  attempt {attempt} failed ({e}); retrying")
            resumed = True
            time.sleep(min(2 * attempt, 10))
            continue
        why = verify(part, spec)
        if why is None:
            break
        if resumed and clean_retry_left:
            clean_retry_left -= 1
            log(f"  resumed file failed verification ({why}); retrying once from scratch")
            os.truncate(part, 0)
            resumed = False
            attempt = 0
            continue
        os.remove(part)
        raise FetchError(f"{mid}: verification failed ({why})")

    os.makedirs(os.path.dirname(final), exist_ok=True)
    os.replace(part, final)
    shutil.rmtree(stage, ignore_errors=True)
    try:
        os.rmdir(os.path.join(dest, ".partial"))
    except OSError:
        pass
    log(f"{mid}: done ({human(spec['bytes'])}, sha256 verified) -> {local_path(spec)}")
    return downloaded


def select(registry, only, with_full):
    if only:
        ids = [s.strip() for s in only.split(",") if s.strip()]
        unknown = [i for i in ids if i not in registry]
        if unknown:
            raise SystemExit(f"unknown model id(s): {', '.join(unknown)}; known: {', '.join(registry)}")
        needs_full = [i for i in ids if i in FULL_ONLY and not with_full]
        if needs_full:
            raise SystemExit(f"{', '.join(needs_full)} needs --with-full")
        return ids
    return [i for i in registry if with_full or i not in FULL_ONLY]


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    p.add_argument("--dest", required=True, help="mirror directory, e.g. $S/models")
    p.add_argument("--only", default="", help="comma-separated model ids, ortwasm and ortwasm-plain for ORT's binaries (default: all but htdemucs6s_full)")
    p.add_argument("--with-full", action="store_true", help="also fetch htdemucs6s_full (285 MB)")
    p.add_argument("--check", action="store_true", help="verify the mirror only, no network")
    p.add_argument("--registry", default=REGISTRY, help=argparse.SUPPRESS)
    p.add_argument("--ort-wasm", default=ORT_WASM, help=argparse.SUPPRESS)
    args = p.parse_args(argv)

    try:
        registry = load_registry(args.registry)
        registry.update(load_ort_wasm(args.ort_wasm))
    except (OSError, ValueError, KeyError, FetchError) as e:
        print(f"error: {e}", file=sys.stderr)
        return 2
    try:
        ids = select(registry, args.only, args.with_full)
    except SystemExit as e:
        print(f"error: {e}", file=sys.stderr)
        return 2

    dest = os.path.abspath(args.dest)
    if os.path.commonpath([dest, REPO_ROOT]) == REPO_ROOT:
        print(f"error: --dest must be outside the repository ({REPO_ROOT})", file=sys.stderr)
        return 2

    if args.check:
        bad = 0
        for mid in ids:
            why = verify(os.path.join(dest, *local_path(registry[mid]).split("/")), registry[mid])
            log(f"{mid}: {'ok' if why is None else why}")
            bad += why is not None
        print(f"checked {len(ids)} model(s) in {dest}: {len(ids) - bad} ok, {bad} missing or wrong", flush=True)
        return 1 if bad else 0

    os.makedirs(dest, exist_ok=True)
    total = 0
    fetched = 0
    failed = []
    for mid in ids:
        try:
            got = fetch_one(mid, registry[mid], dest)
        except FetchError as e:
            log(f"error: {e}")
            failed.append(mid)
            continue
        if got is not None:
            fetched += 1
            total += got
    print(
        f"fetch-models: {len(ids)} model(s), downloaded {fetched} file(s) ({total} bytes), "
        f"{len(ids) - fetched - len(failed)} already present, {len(failed)} failed"
        + (f" ({', '.join(failed)})" if failed else ""),
        flush=True,
    )
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
