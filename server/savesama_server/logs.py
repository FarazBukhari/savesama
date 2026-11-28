"""Server logs: a rotating debug-level file, one trace id per resolve/job, safe to share.

Every line in the file is UTC ISO-8601 so the app can merge it with its own log by time.
Redaction runs on the formatted line (tracebacks included): the pairing token, anonymous
platform tokens and signed CDN query strings never reach the file. Post links stay (minus
tracking params) because they are what a bug report needs to reproduce.
"""

from __future__ import annotations

import contextlib
import contextvars
import logging
import logging.handlers
import os
import platform
import re
import secrets
import sys
import threading
import time
import urllib.parse

from . import __version__

LOG_FILE = "server.log"
MAX_BYTES = 2_000_000
BACKUPS = 3
BUNDLE_BYTES = 3_000_000

_dir: str | None = None
trace: contextvars.ContextVar[str] = contextvars.ContextVar("trace", default="-")

_secrets: set[str] = set()
_CDN_HOST = re.compile(r"(?:^|\.)(?:cdninstagram\.com|fbcdn\.net|googlevideo\.com|ytimg\.com|ggpht\.com|"
                       r"tiktokcdn(?:-[a-z]+)?\.com|tiktokv\.[a-z]+|ibyteimg\.com|byteoversea\.com|"
                       r"akamaized\.net)$", re.I)
_URL = re.compile(r"https?://[^\s\"'<>\\]+")
_DROP_PARAMS = re.compile(r"^(?:igsh|igshid|si|fbclid|utm_\w+|ref|ref_src|_r|_t|is_from_webapp|sender_device|"
                          r"lsd|fb_dtsg|token|access_token|csrftoken|sessionid|signature|sig)$", re.I)
_KV = re.compile(r"""(?i)(["']?\b(?:lsd|x-fb-lsd|fb_dtsg|csrftoken|x-csrftoken|sessionid|authorization|"""
                 r"""token|access_token)\b["']?\s*[:=]\s*["']?)(?:bearer\s+)?[^\s"'&,;}\]]+""")


def add_secret(value: str | None) -> None:
    if value and len(value) >= 8:
        _secrets.add(value)


def _clean_url(m: re.Match) -> str:
    url = m.group(0)
    try:
        parts = urllib.parse.urlsplit(url)
    except ValueError:
        return url
    if not parts.query:
        return url
    if _CDN_HOST.search(parts.hostname or ""):
        return urllib.parse.urlunsplit(parts._replace(query="[signed]", fragment=""))
    query = [(k, v) for k, v in urllib.parse.parse_qsl(parts.query, keep_blank_values=True)
             if not _DROP_PARAMS.match(k)]
    return urllib.parse.urlunsplit(parts._replace(query=urllib.parse.urlencode(query)))


def redact(text: str) -> str:
    for s in _secrets:
        text = text.replace(s, "[token]")
    text = _URL.sub(_clean_url, text)
    return _KV.sub(lambda m: m.group(1) + "[redacted]", text)


@contextlib.contextmanager
def traced(prefix: str, ident: str | None = None):
    """Tag every log line in this block with one id. Nested blocks keep the outer id."""
    if ident is None and trace.get() != "-":
        yield trace.get()
        return
    tid = prefix + (ident or secrets.token_hex(3))
    token = trace.set(tid)
    try:
        yield tid
    finally:
        trace.reset(token)


class _TraceFilter(logging.Filter):
    def filter(self, record):
        record.trace = trace.get()
        return True


class _Formatter(logging.Formatter):
    def __init__(self, fmt: str, utc_iso: bool):
        super().__init__(fmt)
        self.utc_iso = utc_iso

    def formatTime(self, record, datefmt=None):
        if self.utc_iso:
            return time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(record.created)) + ".%03dZ" % record.msecs
        return time.strftime("%H:%M:%S", time.localtime(record.created))

    def format(self, record):
        return redact(super().format(record))


def setup(data_dir: str, verbose: bool) -> None:
    global _dir
    _dir = data_dir
    os.makedirs(data_dir, exist_ok=True)
    root = logging.getLogger()
    root.setLevel(logging.DEBUG)
    console = logging.StreamHandler(sys.stderr)
    console.setLevel(logging.DEBUG if verbose else logging.INFO)
    console.setFormatter(_Formatter("%(asctime)s %(levelname)s %(name)s [%(trace)s]: %(message)s", False))
    console.addFilter(_TraceFilter())
    root.addHandler(console)
    try:
        fileh = logging.handlers.RotatingFileHandler(os.path.join(data_dir, LOG_FILE), maxBytes=MAX_BYTES,
                                                     backupCount=BACKUPS, encoding="utf-8")
        fileh.setFormatter(_Formatter("%(asctime)s %(levelname)s %(name)s [%(trace)s] %(message)s", True))
        fileh.addFilter(_TraceFilter())
        root.addHandler(fileh)
    except OSError:
        pass
    if not verbose:  # the app polls every second; keep those out of the file
        logging.getLogger("savesama.http.poll").setLevel(logging.INFO)

    crash = logging.getLogger("savesama.crash")
    sys.excepthook = lambda t, v, tb: crash.critical("uncaught exception", exc_info=(t, v, tb))
    threading.excepthook = lambda a: crash.critical(
        "uncaught exception in thread %s", getattr(a.thread, "name", "?"),
        exc_info=(a.exc_type, a.exc_value, a.exc_traceback))


def environment(name: str | None = None) -> list[str]:
    import shutil

    from .pairing import is_termux

    lines = [f"server: savesama {__version__}" + (f" ({name})" if name else ""),
             f"python: {platform.python_version()} ({sys.executable})",
             f"os: {platform.platform()}" + (" (Termux)" if is_termux() else ""),
             f"ffmpeg: {shutil.which('ffmpeg') or 'missing'}"]
    try:
        import yt_dlp.version

        from .extractors import ytdlp

        lines += [f"yt-dlp: {yt_dlp.version.__version__}", f"js runtime: {ytdlp.runtime_summary()}"]
    except Exception as e:  # noqa: BLE001 - a broken yt-dlp is exactly what the bundle must show
        lines.append(f"yt-dlp: unavailable ({e})")
    return lines


def bundle(data_dir: str | None = None, name: str | None = None) -> str:
    """Environment header + the newest BUNDLE_BYTES of the log files, oldest line first."""
    data_dir = data_dir or _dir or ""
    paths = [os.path.join(data_dir, LOG_FILE + (f".{i}" if i else "")) for i in range(BACKUPS, -1, -1)]
    chunks, size = [], 0
    for path in reversed(paths):  # newest first, until the budget is spent
        try:
            with open(path, "rb") as fh:
                data = fh.read()
        except OSError:
            continue
        if size + len(data) > BUNDLE_BYTES:
            data = data[len(data) - (BUNDLE_BYTES - size):]
            data = data[data.find(b"\n") + 1:]
            chunks.append(data)
            break
        chunks.append(data)
        size += len(data)
    body = b"".join(reversed(chunks)).decode("utf-8", "replace")
    head = ["# SaveSama server logs", "generated: " + time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            *environment(name), "#" * 40]
    return redact("\n".join(head) + "\n" + body)
