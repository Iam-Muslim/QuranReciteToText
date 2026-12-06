"""Runtime bootstrap coordinator for QuranReciteToText.

Handles Windows console streams, auto-installs missing dependencies on first run,
bypasses SSL certificate verification issues, and preloads bundled MSVC runtime DLLs.
"""

from __future__ import annotations

import os
import sys

# Silence pip and Python launcher background update checks, prevent OpenMP thread busy-spin
os.environ["PIP_DISABLE_PIP_VERSION_CHECK"] = "1"
os.environ["PYLAUNCH_NO_UPDATE_CHECK"] = "1"
os.environ.setdefault("OMP_WAIT_POLICY", "PASSIVE")
os.environ.setdefault("KMP_BLOCKTIME", "0")

import ssl
import ctypes
import shutil
import subprocess
import importlib.util
from pathlib import Path

_BIN_DIR = Path(__file__).resolve().parent
_PROJECT_ROOT = _BIN_DIR.parent.parent


def fix_windows_console() -> None:
    """Ensures UTF-8 console output is visible on Windows."""
    if sys.platform != "win32":
        return

    if sys.stdout is None or sys.stderr is None or "pythonw" in sys.executable.lower():
        try:
            if ctypes.windll.kernel32.AttachConsole(-1) != 0:
                sys.stdout = sys.stdout or open("CONOUT$", "w", encoding="utf-8")
                sys.stderr = sys.stderr or open("CONOUT$", "w", encoding="utf-8")
        except Exception:
            pass

    for stream in (sys.stdout, sys.stderr):
        if stream is not None:
            try:
                stream.reconfigure(encoding="utf-8")
            except Exception:
                pass


def fix_ssl_certificates() -> None:
    """Points Python's default trust store at certifi's CA bundle.

    Fresh Windows Python installs frequently have an empty system trust store,
    which used to be worked around by disabling TLS verification entirely.
    Using certifi keeps certificate checks enabled for pip and every other
    outbound request in this process.
    """
    try:
        import certifi
        ssl._create_default_https_context = lambda: ssl.create_default_context(cafile=certifi.where())
    except Exception:
        pass


# Fallback only: `requirements.txt` at the project root is the source of truth,
# the same list the desktop app installs into its engine venv.
_FALLBACK_REQUIREMENTS = ("numpy", "onnxruntime", "numba", "miniaudio", "scipy")


def _requirement_specs() -> list[str]:
    """Returns pip specs from the shared `requirements.txt`.

    Reading the file keeps this bootstrap in lockstep with the app and CLI
    lists, so a package added there is never silently skipped on first run.
    """
    try:
        raw_lines = (_PROJECT_ROOT / "requirements.txt").read_text(encoding="utf-8").splitlines()
    except OSError:
        return list(_FALLBACK_REQUIREMENTS)

    specs = []
    for raw_line in raw_lines:
        line = raw_line.split("#", 1)[0].strip()
        if line and not line.startswith("-"):
            specs.append(line)
    return specs or list(_FALLBACK_REQUIREMENTS)


def _distribution_name(spec: str) -> str:
    """Strips version specifiers/extras so a spec can be checked by name."""
    name = spec
    for separator in ("=", "<", ">", "~", "!", "[", ";", " "):
        name = name.split(separator, 1)[0]
    return name.strip()


def _is_package_installed(pkg_name: str) -> bool:
    """Checks if a distribution package or module is installed in the current environment."""
    try:
        import importlib.metadata
        importlib.metadata.version(pkg_name)
        return True
    except Exception:
        return importlib.util.find_spec(pkg_name.replace("-", "_")) is not None


def ensure_pip_dependencies() -> None:
    """Installs missing requirements via pip on first run."""
    missing_specs = [spec for spec in _requirement_specs() if not _is_package_installed(_distribution_name(spec))]

    pip_cmd = [sys.executable, "-m", "pip", "install", "--disable-pip-version-check", "--no-warn-script-location"]

    if missing_specs:
        print("=" * 60)
        print(f"[*] Missing base dependencies: {', '.join(_distribution_name(spec) for spec in missing_specs)}")
        print("[*] Installing base requirements via pip. Please wait...")
        print("=" * 60, flush=True)
        try:
            subprocess.check_call([*pip_cmd, *missing_specs])
            print("[*] Base dependencies installed successfully!\n", flush=True)
        except Exception as exc:
            print(f"[!] Failed to install base dependencies: {exc}", file=sys.stderr)
            print("[!] Please run manually: pip install -r requirements.txt", file=sys.stderr)
            sys.exit(1)


def load_msvc_runtime() -> None:
    """Preloads bundled Visual C++ runtime DLLs for onnxruntime."""
    if sys.platform != "win32" or not _BIN_DIR.is_dir():
        return

    if hasattr(os, "add_dll_directory"):
        try:
            os.add_dll_directory(str(_BIN_DIR))
        except Exception:
            pass

    dll_names = (
        "vcruntime140.dll",
        "vcruntime140_1.dll",
        "msvcp140.dll",
        "msvcp140_1.dll",
        "msvcp140_2.dll",
        "msvcp140_codecvt_ids.dll",
        "vcomp140.dll",
    )

    for name in dll_names:
        dll_file = _BIN_DIR / name
        if dll_file.is_file():
            try:
                ctypes.CDLL(str(dll_file))
            except Exception:
                pass

    # Preload bundled MSVC runtimes
    pass


def bootstrap() -> None:
    """Executes environment bootstrap."""
    fix_windows_console()
    fix_ssl_certificates()
    ensure_pip_dependencies()
    load_msvc_runtime()


# Execute automatically on import
bootstrap()
