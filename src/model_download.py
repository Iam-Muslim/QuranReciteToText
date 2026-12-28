"""Downloads the Zipformer model for command-line and Python API users.

The desktop app downloads the model itself during Setup (engine_manager/models.rs),
so this module never downloads anything when the app is running the engine.
"""

from __future__ import annotations

import errno
import hashlib
import http.client
import os
import re
import shutil
import ssl
import sys
import time
import urllib.error
import urllib.request
from contextlib import contextmanager
from pathlib import Path
from typing import Iterator, Optional

# When a new model is published, update these three values together.
MODEL_URL = "https://github.com/Recite-Quran/Natlu/releases/download/models-latest/zipformer_p_arabic_v3.int8.onnx"
MODEL_SIZE = 72_705_392
MODEL_SHA256 = "6a5ddafa9c5e5c01260d30264031b341785bdc152e9ef1d569b41c8c278508eb"

# Anything smaller is not a model (the desktop app uses the same limit).
MIN_MODEL_SIZE = 10_000_000

APP_IDENTIFIER = "com.iammuslim.quranrecitetotext"
TIMEOUT_S = 30
MAX_FAILURES = 5
CHUNK_SIZE = 256 * 1024
# A connection that delivered this much is slow or unstable, not dead.
GOOD_PROGRESS = 1024 * 1024
RETRY_HTTP_CODES = {408, 425, 429, 500, 502, 503, 504}


class ModelDownloadError(RuntimeError):
    """The model could not be downloaded; the message says what to do."""


class _TemporaryError(Exception):
    """A network problem that is worth another try."""


def ensure_zipformer_model(model_path: str) -> None:
    """Makes sure the model file exists, downloading it only when it is missing."""
    target = Path(model_path)
    if _is_usable(target):
        return
    # The desktop app sets this variable and manages its own model files.
    if os.environ.get("QURAN_PROJECT_ROOT"):
        return

    lock_path = target.with_name(target.name + ".lock")
    try:
        target.parent.mkdir(parents=True, exist_ok=True)
        with _only_one_process(lock_path):
            # Another process may have finished the download while this one waited.
            if not _is_usable(target) and not _copy_from_desktop_app(target):
                _download(target)
    except KeyboardInterrupt:
        _say("Download stopped. Run the command again to continue from the same place.")
        raise
    except OSError as err:
        raise ModelDownloadError(_with_manual_steps(f"Could not save the model: {err}", target)) from err

    try:
        lock_path.unlink()
    except OSError:
        pass


def _is_usable(path: Path) -> bool:
    try:
        size = path.stat().st_size
    except FileNotFoundError:
        return False
    if size < MIN_MODEL_SIZE:
        return False
    if size < MODEL_SIZE:
        # It may be a model the user made, so it is never replaced automatically.
        _say(
            f"Note: {path} is smaller than the official model ({size:,} of {MODEL_SIZE:,} bytes). "
            "If it fails to load, delete it and run again to download a fresh copy."
        )
    return True


# -- One download at a time ----------------------------------------------------

def _lock(handle, acquire: bool) -> None:
    if os.name == "nt":
        import msvcrt

        handle.seek(0)
        msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK if acquire else msvcrt.LK_UNLCK, 1)
    else:
        import fcntl

        fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB if acquire else fcntl.LOCK_UN)


@contextmanager
def _only_one_process(lock_path: Path) -> Iterator[None]:
    """Holds a system lock, which is released even if the process is killed."""
    with open(lock_path, "a+b") as handle:
        locked = False
        waiting = False
        while not locked:
            try:
                _lock(handle, acquire=True)
                locked = True
            except OSError as err:
                if err.errno not in (errno.EACCES, errno.EAGAIN, errno.EDEADLK):
                    break  # This disk has no lock support; the checksum still protects the file.
                if not waiting:
                    waiting = True
                    _say("Another process is already downloading the model. Waiting for it...")
                time.sleep(0.5)
        try:
            yield
        finally:
            if locked:
                _lock(handle, acquire=False)


# -- Reuse the desktop app's copy ----------------------------------------------

def _desktop_app_model(name: str) -> Path:
    if sys.platform == "win32":
        base = Path(os.environ.get("APPDATA") or Path.home() / "AppData" / "Roaming")
    elif sys.platform == "darwin":
        base = Path.home() / "Library" / "Application Support"
    else:
        base = Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local" / "share")
    return base / APP_IDENTIFIER / "models" / name


def _copy_from_desktop_app(target: Path) -> bool:
    """Copies the model the desktop app already downloaded, if there is one."""
    try:
        source = _desktop_app_model(target.name)
        if source.stat().st_size != MODEL_SIZE or _sha256(source) != MODEL_SHA256:
            return False
        part = _part_path(target)
        shutil.copyfile(source, part)
        os.replace(part, target)
    except (OSError, RuntimeError):
        return False
    _say(f"Using the model already downloaded by the desktop app: {source}")
    return True


# -- Download ------------------------------------------------------------------

def _download(target: Path) -> None:
    part = _part_path(target)
    failures = 0
    resumed = False
    restarted = False

    while True:
        start = _size(part)
        resumed = resumed or start > 0
        if start < MODEL_SIZE:
            free = shutil.disk_usage(target.parent).free
            if free < MODEL_SIZE - start:
                raise ModelDownloadError(
                    _with_manual_steps(
                        f"Not enough disk space: {_mb(MODEL_SIZE - start)} MB needed, {_mb(free)} MB free.", target
                    )
                )
            _say(
                f"Continuing the model download from {_mb(start)} of {_mb(MODEL_SIZE)} MB..."
                if start
                else f"Downloading the speech model ({_mb(MODEL_SIZE)} MB, first run only)..."
            )
            try:
                _fetch(part, start, target)
            except _TemporaryError as err:
                failures = 1 if _size(part) - start >= GOOD_PROGRESS else failures + 1
                if failures >= MAX_FAILURES:
                    raise ModelDownloadError(
                        _with_manual_steps(f"The model download failed: {err}. Run again to continue it.", target)
                    ) from err
                delay = 2**failures
                _say(f"Connection problem: {err}. Trying again in {delay} s ({failures}/{MAX_FAILURES - 1})...")
                time.sleep(delay)
                continue

        if _sha256(part) == MODEL_SHA256:
            os.replace(part, target)
            _say(f"Model ready: {target}")
            return

        part.unlink(missing_ok=True)
        if restarted or not resumed:
            raise ModelDownloadError(
                _with_manual_steps("The downloaded model is not the expected file (checksum mismatch).", target)
            )
        # The data left by an earlier download is damaged: start clean, once.
        _say("The unfinished download is damaged. Starting again from the beginning...")
        restarted = True


def _fetch(part: Path, start: int, target: Path) -> None:
    """Downloads the bytes that are still missing from `part`."""
    headers = {"User-Agent": "QuranReciteToText", "Accept-Encoding": "identity"}
    if start:
        headers["Range"] = f"bytes={start}-"

    try:
        response = urllib.request.urlopen(
            urllib.request.Request(MODEL_URL, headers=headers), timeout=TIMEOUT_S, context=_tls_context()
        )
    except urllib.error.HTTPError as err:
        err.close()
        if err.code == 416:  # The server cannot continue from here.
            part.unlink(missing_ok=True)
            raise _TemporaryError("the server could not continue the download") from err
        if err.code in RETRY_HTTP_CODES:
            raise _TemporaryError(f"the server answered HTTP {err.code}") from err
        raise ModelDownloadError(
            _with_manual_steps(f"The model download was refused (HTTP {err.code}).", target)
        ) from err
    except (OSError, http.client.HTTPException) as err:
        reason = getattr(err, "reason", None) or err
        if isinstance(reason, ssl.SSLCertVerificationError):
            raise ModelDownloadError(
                _with_manual_steps(
                    f"The secure connection could not be verified ({reason.verify_message}). "
                    "Check the computer's date and time, and any proxy or antivirus.",
                    target,
                )
            ) from err
        raise _TemporaryError(str(reason) or type(reason).__name__) from err

    with response:
        total: Optional[int]
        if response.status == 206:
            match = re.fullmatch(r"bytes (\d+)-\d+/(\d+)", response.headers.get("Content-Range", ""))
            if not match or int(match[1]) != start:
                part.unlink(missing_ok=True)
                raise _TemporaryError("the server continued from the wrong place")
            total = int(match[2])
        else:
            start = 0  # The server sent the whole file.
            length = response.headers.get("Content-Length", "")
            total = int(length) if length.isdigit() else None

        # Stop before wasting data on a login page or a different model.
        if total not in (None, MODEL_SIZE) or response.headers.get_content_type() == "text/html":
            raise ModelDownloadError(
                _with_manual_steps(
                    "The server sent a different file than expected. The network may need a login, "
                    "or a newer version of this project is available.",
                    target,
                )
            )

        done = start
        progress = _Progress()
        with open(part, "ab" if start else "wb") as out:
            try:
                while done <= MODEL_SIZE:
                    try:
                        chunk = response.read(CHUNK_SIZE)
                    except (OSError, http.client.HTTPException) as err:
                        raise _TemporaryError(str(err) or type(err).__name__) from err
                    if not chunk:
                        break
                    out.write(chunk)
                    done += len(chunk)
                    progress.show(done)
            finally:
                progress.end()
            out.flush()
            os.fsync(out.fileno())

    if done < MODEL_SIZE:
        raise _TemporaryError("the connection closed early")


def _tls_context() -> ssl.SSLContext:
    """Verifies certificates with the system's authorities and certifi's."""
    context = ssl.create_default_context()
    try:
        import certifi

        context.load_verify_locations(certifi.where())
    except (ImportError, OSError):
        pass
    return context


# -- Small helpers -------------------------------------------------------------

def _part_path(target: Path) -> Path:
    return target.with_name(target.name + ".part")


def _size(path: Path) -> int:
    try:
        return path.stat().st_size
    except FileNotFoundError:
        return 0


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        while chunk := handle.read(1024 * 1024):
            digest.update(chunk)
    return digest.hexdigest()


def _mb(size: int) -> str:
    return f"{size / 1_000_000:.1f}"


def _with_manual_steps(problem: str, target: Path) -> str:
    return f"{problem}\nTo install it by hand, download:\n  {MODEL_URL}\nand save it as:\n  {target}"


def _say(message: str) -> None:
    # stdout carries the JSON output of `--progress`, so messages use stderr.
    if sys.stderr is not None:
        print(f"[*] {message}", file=sys.stderr, flush=True)


class _Progress:
    """A live counter in a terminal, or one line per 10% in a log file."""

    def __init__(self) -> None:
        self.live = sys.stderr is not None and sys.stderr.isatty()
        self.last_time = 0.0
        self.last_step: Optional[int] = None

    def show(self, done: int) -> None:
        percent = min(100, done * 100 // MODEL_SIZE)
        text = f"{percent}% ({_mb(done)} of {_mb(MODEL_SIZE)} MB)"
        if self.live:
            now = time.monotonic()
            if now - self.last_time >= 0.2 or done >= MODEL_SIZE:
                self.last_time = now
                print(f"\r    {text}   ", end="", file=sys.stderr, flush=True)
        elif self.last_step is None:
            self.last_step = percent // 10
        elif percent // 10 > self.last_step:
            self.last_step = percent // 10
            _say(text)

    def end(self) -> None:
        if self.live and self.last_time:
            print(file=sys.stderr, flush=True)
