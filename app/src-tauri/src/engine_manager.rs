//! Engine Manager — direct process execution of the local aligner script.
//!
//! NO FastAPI server. NO ports. NO HTTP.
//!
//! Rust owns:
//!   - Python env resolution (existing portable -> portable download -> validated system fallback -> isolated venv)
//!   - pip streaming install (unbuffered, timeouts, retries)
//!   - Model verification/downloads (bundled resources or writable app_data/models)
//!   - Spawning the aligner script (`local_word_timing_segmenter.py`) directly
//!     and forwarding stdout/stderr as Tauri events

use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

use lazy_static::lazy_static;
use serde::{Deserialize, Serialize};
use tauri::path::BaseDirectory;
use tauri::{AppHandle, Emitter, Manager};

use crate::process_utils::{configure_command_no_window, sanitize_cmd_error};

pub const MIN_PYTHON_MAJOR: u8 = 3;
pub const MIN_PYTHON_MINOR: u8 = 10;
pub const MAX_PYTHON_MINOR: u8 = 12;

/// Written inside the engine venv after `word_timing_requirements.txt` is
/// successfully installed, so readiness checks never report a half-built env.
/// Its contents are the fingerprint of the requirements file that was
/// installed; a release that adds a package changes the fingerprint, which
/// makes `resolve_ready_python_exe` treat the old env as not ready and lets
/// setup install the missing package instead of reusing the stale venv.
const DEPENDENCIES_MARKER: &str = ".word_timing_deps_ready";

const DOWNLOAD_CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
const DOWNLOAD_CHUNK_TIMEOUT: Duration = Duration::from_secs(30);
const DOWNLOAD_MAX_ATTEMPTS: usize = 3;
const SYSTEM_PYTHON_OVERRIDE_FILE: &str = "engine_python_override.txt";

// ── Global state ─────────────────────────────────────────────────────────────

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SetupMissingItem {
    pub id: String,
    pub title: String,
    pub url: String,
    pub target_path: String,
    pub target_dir: String,
    pub instructions: String,
    pub reason: String,
}

struct WorkerShared {
    active_job: AtomicBool,
    warm_ready: AtomicBool,
    cancelled: AtomicBool,
    stderr_lines: Mutex<Vec<String>>,
}

struct WarmWorker {
    id: u64,
    app_handle: Mutex<AppHandle>,
    child: Mutex<Option<Child>>,
    stdin: Mutex<Option<ChildStdin>>,
    resp_rx: Mutex<Option<mpsc::Receiver<String>>>,
    shared: Arc<WorkerShared>,
}

struct EngineGlobalState {
    /// Persistent warm alignment worker process (if running).
    worker: Mutex<Option<Arc<WarmWorker>>>,
    worker_seq: AtomicU64,
    ready: AtomicBool,
    installing: AtomicBool,
    /// True while the active alignment process is frozen (OS-level suspend).
    paused: AtomicBool,
    progress: Mutex<u8>,
    python_exe: Mutex<String>,
    status_message: Mutex<String>,
    last_error: Mutex<String>,
    missing_items: Mutex<Vec<SetupMissingItem>>,
}

lazy_static! {
    static ref STATE: EngineGlobalState = EngineGlobalState {
        worker: Mutex::new(None),
        worker_seq: AtomicU64::new(1),
        ready: AtomicBool::new(false),
        installing: AtomicBool::new(false),
        paused: AtomicBool::new(false),
        progress: Mutex::new(0),
        python_exe: Mutex::new(String::new()),
        status_message: Mutex::new("Engine uninitialized".to_string()),
        last_error: Mutex::new(String::new()),
        missing_items: Mutex::new(Vec::new()),
    };
    /// Serializes `start_engine` so startup setup and user-triggered retries never race.
    static ref SETUP_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::new(());
    /// Serializes worker spawn/reuse transitions so concurrent warm + run calls never race.
    static ref WORKER_LOCK: Mutex<()> = Mutex::new(());
}

// ── Status helpers ────────────────────────────────────────────────────────────

/// Recovers the guard from a poisoned mutex instead of panicking.
///
/// A panic while a lock is held poisons it; with plain `.unwrap()` every
/// subsequent call panics too, which would break the status poll the UI runs
/// continuously. The guarded values here are plain strings/flags, so the data
/// is still coherent and safe to read after a panic.
macro_rules! lock_or_recover {
    ($mutex:expr) => {
        $mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    };
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct EngineStatus {
    pub ready: bool,
    pub installing: bool,
    pub progress: u8,
    pub python: String,
    pub message: String,
    pub error: String,
    pub missing_items: Vec<SetupMissingItem>,
}

pub fn get_engine_status() -> EngineStatus {
    EngineStatus {
        ready: STATE.ready.load(Ordering::Relaxed),
        installing: STATE.installing.load(Ordering::Relaxed),
        progress: *lock_or_recover!(STATE.progress),
        python: lock_or_recover!(STATE.python_exe).clone(),
        message: lock_or_recover!(STATE.status_message).clone(),
        error: lock_or_recover!(STATE.last_error).clone(),
        missing_items: lock_or_recover!(STATE.missing_items).clone(),
    }
}

fn emit_status_events(
    app: Option<&AppHandle>,
    msg: &str,
    progress: u8,
    ready: bool,
    error: Option<&str>,
    missing_items: &[SetupMissingItem],
) {
    if let Some(handle) = app {
        let installing = STATE.installing.load(Ordering::Relaxed);
        let _ = handle.emit(
            "engine-status",
            serde_json::json!({
                "ready": ready,
                "installing": installing,
                "message": msg,
                "progress": progress,
                "error": error.unwrap_or(""),
                "missing_items": missing_items
            }),
        );
        let mut install_payload = serde_json::json!({
            "message": msg,
            "progress": progress,
            "ready": ready,
            "missing_items": missing_items
        });
        if let Some(err) = error {
            if let Some(obj) = install_payload.as_object_mut() {
                obj.insert("error".to_string(), serde_json::json!(err));
                obj.insert(
                    "message".to_string(),
                    serde_json::json!(format!("Setup error: {}", err)),
                );
            }
        }
        let _ = handle.emit("install-status", install_payload);
    }
}

pub fn reset_setup_state(app: Option<&AppHandle>, msg: &str, progress: u8) {
    if let Ok(mut m) = STATE.status_message.lock() {
        *m = msg.to_string();
    }
    if let Ok(mut e) = STATE.last_error.lock() {
        e.clear();
    }
    if let Ok(mut items) = STATE.missing_items.lock() {
        items.clear();
    }
    if let Ok(mut p) = STATE.progress.lock() {
        *p = progress;
    }
    STATE.ready.store(false, Ordering::Relaxed);
    STATE.installing.store(true, Ordering::Relaxed);
    emit_status_events(app, msg, progress, false, None, &[]);
}

pub fn set_status_progress(app: Option<&AppHandle>, msg: &str, progress: u8, ready: bool) {
    if let Ok(mut m) = STATE.status_message.lock() {
        *m = msg.to_string();
    }
    if let Ok(mut e) = STATE.last_error.lock() {
        e.clear();
    }
    if ready {
        if let Ok(mut items) = STATE.missing_items.lock() {
            items.clear();
        }
    }
    STATE.ready.store(ready, Ordering::Relaxed);
    STATE.installing.store(!ready, Ordering::Relaxed);

    let mut eff_p = progress;
    if let Ok(mut p) = STATE.progress.lock() {
        if ready {
            *p = 100;
            eff_p = 100;
        } else if progress > *p {
            *p = progress;
            eff_p = progress;
        } else {
            eff_p = *p;
        }
    }

    emit_status_events(app, msg, eff_p, ready, None, &[]);
}

pub fn set_status_error_with_items(
    app: &AppHandle,
    err_msg: &str,
    missing_items: Vec<SetupMissingItem>,
) {
    if let Ok(mut m) = STATE.status_message.lock() {
        *m = err_msg.to_string();
    }
    if let Ok(mut e) = STATE.last_error.lock() {
        *e = err_msg.to_string();
    }
    if let Ok(mut items) = STATE.missing_items.lock() {
        *items = missing_items.clone();
    }
    if let Ok(mut p) = STATE.progress.lock() {
        *p = 0;
    }
    STATE.ready.store(false, Ordering::Relaxed);
    STATE.installing.store(false, Ordering::Relaxed);
    emit_status_events(Some(app), err_msg, 0, false, Some(err_msg), &missing_items);
}

// ── Aligner script resolution ────────────────────────────────────────────────

/// File name of the local aligner script shipped with the app.
const ALIGNER_SCRIPT_NAME: &str = "local_word_timing_segmenter.py";
/// Location of the aligner script inside the Tauri resource directory.
const ALIGNER_SCRIPT_RESOURCE: &str = "python/local_word_timing_segmenter.py";
/// pip requirements for the aligner runtime, shipped next to the script.
const WORD_TIMING_REQUIREMENTS_NAME: &str = "word_timing_requirements.txt";
const WORD_TIMING_REQUIREMENTS_RESOURCE: &str = "python/word_timing_requirements.txt";

/// Resolves the absolute path to the aligner script.
///
/// Order: bundled Tauri resource (production builds) → source-tree checkout
/// next to this crate (development). No other fallbacks are assumed.
fn resolve_aligner_script(app_handle: &AppHandle) -> Result<PathBuf, String> {
    if let Ok(resource) = app_handle
        .path()
        .resolve(ALIGNER_SCRIPT_RESOURCE, BaseDirectory::Resource)
    {
        let resource = clean_windows_path(resource);
        if resource.is_file() {
            return Ok(resource);
        }
    }
    let source = clean_windows_path(
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("python")
            .join(ALIGNER_SCRIPT_NAME),
    );
    if source.is_file() {
        return Ok(source);
    }
    Err(format!(
        "Could not locate aligner script `{}`",
        ALIGNER_SCRIPT_NAME
    ))
}

/// Resolves the pip requirements file for the aligner runtime.
fn resolve_word_timing_requirements(app_handle: &AppHandle) -> Result<PathBuf, String> {
    if let Ok(resource) = app_handle
        .path()
        .resolve(WORD_TIMING_REQUIREMENTS_RESOURCE, BaseDirectory::Resource)
    {
        let resource = clean_windows_path(resource);
        if resource.is_file() {
            return Ok(resource);
        }
    }
    let source = clean_windows_path(
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("python")
            .join(WORD_TIMING_REQUIREMENTS_NAME),
    );
    if source.is_file() {
        return Ok(source);
    }
    Err(format!(
        "Could not locate `{}`",
        WORD_TIMING_REQUIREMENTS_NAME
    ))
}

// ── Python resolution ─────────────────────────────────────────────────────────

/// Runs a command with a hard timeout, capturing stdout/stderr.
///
/// Drains stdout and stderr concurrently on reader threads so pipes never
/// deadlock on large output, and kills the child if the timeout expires.
fn run_command_with_timeout(cmd: &mut Command, timeout: Duration) -> Option<std::process::Output> {
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());
    let mut child = cmd.spawn().ok()?;

    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();

    let out_handle = std::thread::spawn(move || -> Vec<u8> {
        use std::io::Read;
        let mut buf = Vec::new();
        if let Some(mut s) = stdout_pipe {
            let _ = s.read_to_end(&mut buf);
        }
        buf
    });
    let err_handle = std::thread::spawn(move || -> Vec<u8> {
        use std::io::Read;
        let mut buf = Vec::new();
        if let Some(mut s) = stderr_pipe {
            let _ = s.read_to_end(&mut buf);
        }
        buf
    });

    let started = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break Some(st),
            Ok(None) => {
                if started.elapsed() > timeout {
                    let _ = child.kill();
                    let _ = child.wait();
                    break None;
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(_) => {
                let _ = child.kill();
                break None;
            }
        }
    };

    let stdout = out_handle.join().unwrap_or_default();
    let stderr = err_handle.join().unwrap_or_default();

    status.map(|st| std::process::Output {
        status: st,
        stdout,
        stderr,
    })
}

fn is_windows_apps_path(path: &Path) -> bool {
    #[cfg(target_os = "windows")]
    {
        path.to_string_lossy()
            .to_lowercase()
            .contains("\\windowsapps\\")
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = path;
        false
    }
}

fn python_version_meets_min(major: u8, minor: u8) -> bool {
    major == MIN_PYTHON_MAJOR && minor >= MIN_PYTHON_MINOR && minor <= MAX_PYTHON_MINOR
}

pub fn read_python_version(python_exe: &Path) -> Option<(u8, u8, u8)> {
    let check_script = "import json,sys; print(json.dumps({'major':sys.version_info[0],'minor':sys.version_info[1],'patch':sys.version_info[2]}))";
    let mut cmd = Command::new(python_exe);
    cmd.args(["-c", check_script]);
    cmd.env("PYTHONUTF8", "1");
    configure_command_no_window(&mut cmd);
    let output = run_command_with_timeout(&mut cmd, Duration::from_secs(5))?;
    if !output.status.success() {
        return None;
    }
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let parsed: serde_json::Value = serde_json::from_str(&stdout).ok()?;
    Some((
        parsed.get("major")?.as_u64()? as u8,
        parsed.get("minor")?.as_u64()? as u8,
        parsed.get("patch")?.as_u64()? as u8,
    ))
}

/// Validates that `python_exe` is a real, working 64-bit Python 3.10–3.12
/// interpreter with `ssl`, `venv`, and `ensurepip`/`pip` usable for creating
/// an isolated virtual environment.
fn validate_base_python(python_exe: &Path) -> Option<PathBuf> {
    if is_windows_apps_path(python_exe) {
        return None;
    }

    let check_script = "import json,struct,sys,ssl,venv,ensurepip; print(json.dumps({'exe':sys.executable,'major':sys.version_info[0],'minor':sys.version_info[1],'bits':struct.calcsize('P')*8}))";
    let mut cmd = Command::new(python_exe);
    cmd.args(["-c", check_script]);
    cmd.env("PYTHONUTF8", "1");
    configure_command_no_window(&mut cmd);
    let output = run_command_with_timeout(&mut cmd, Duration::from_secs(5))?;
    if !output.status.success() {
        return None;
    }

    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let parsed: serde_json::Value = serde_json::from_str(&stdout).ok()?;
    let major = parsed.get("major")?.as_u64()? as u8;
    let minor = parsed.get("minor")?.as_u64()? as u8;
    let bits = parsed.get("bits")?.as_u64()?;
    let exe_str = parsed.get("exe")?.as_str()?;

    if !python_version_meets_min(major, minor) {
        return None;
    }
    #[cfg(target_pointer_width = "64")]
    if bits != 64 {
        return None;
    }
    #[cfg(not(target_pointer_width = "64"))]
    let _ = bits;

    let resolved = PathBuf::from(exe_str);
    if is_windows_apps_path(&resolved) || !resolved.is_file() {
        return None;
    }

    Some(resolved)
}

#[cfg(target_os = "windows")]
fn collect_windows_python_candidates() -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    let path_var = std::env::var("PATH").unwrap_or_default();
    let names = [
        "python3.12.exe",
        "python3.11.exe",
        "python3.10.exe",
        "python.exe",
        "python3.exe",
    ];

    for dir in path_var.split(';') {
        let trimmed = dir.trim();
        if trimmed.is_empty() {
            continue;
        }
        let dir_path = Path::new(trimmed);
        if is_windows_apps_path(dir_path) {
            continue;
        }
        for name in names {
            let candidate = dir_path.join(name);
            // Use symlink_metadata so NTFS AppExecLink reparse points never get treated as normal files.
            if let Ok(meta) = fs::symlink_metadata(&candidate) {
                if meta.is_file() && meta.len() > 10_000 {
                    candidates.push(candidate);
                }
            }
        }
    }

    // Also query the Windows Python Launcher (`py -0p`) if available, skipping WindowsApps stubs.
    let mut py_cmd = Command::new("py");
    py_cmd.args(["-0p"]);
    configure_command_no_window(&mut py_cmd);
    if let Some(output) = run_command_with_timeout(&mut py_cmd, Duration::from_secs(3)) {
        if output.status.success() {
            let stdout = String::from_utf8_lossy(&output.stdout);
            for line in stdout.lines() {
                if let Some(idx) = line.to_lowercase().find("python.exe") {
                    let prefix = &line[..idx + "python.exe".len()];
                    if let Some(drive_idx) = prefix.find(":\\") {
                        if drive_idx >= 1 {
                            let path_str = prefix[drive_idx - 1..].trim();
                            let p = PathBuf::from(path_str);
                            if !is_windows_apps_path(&p) && p.is_file() {
                                candidates.push(p);
                            }
                        }
                    }
                }
            }
        }
    }

    candidates
}

pub fn resolve_system_python() -> Option<PathBuf> {
    #[cfg(target_os = "windows")]
    {
        for candidate in collect_windows_python_candidates() {
            if let Some(valid) = validate_base_python(&candidate) {
                return Some(valid);
            }
        }
        None
    }

    #[cfg(not(target_os = "windows"))]
    {
        let candidates = if cfg!(target_os = "macos") {
            vec![
                "/opt/homebrew/bin/python3.12",
                "/opt/homebrew/bin/python3.11",
                "/opt/homebrew/bin/python3.10",
                "/usr/local/bin/python3.12",
                "/usr/local/bin/python3.11",
                "/usr/local/bin/python3.10",
                "python3.12",
                "python3.11",
                "python3.10",
                "python3",
                "python",
            ]
        } else {
            vec![
                "/usr/local/bin/python3.12",
                "/usr/local/bin/python3.11",
                "/usr/local/bin/python3.10",
                "/usr/bin/python3.12",
                "/usr/bin/python3.11",
                "/usr/bin/python3.10",
                "/usr/bin/python3",
                "python3.12",
                "python3.11",
                "python3.10",
                "python3",
                "python",
            ]
        };

        for candidate in candidates {
            if let Some(valid) = validate_base_python(Path::new(candidate)) {
                return Some(valid);
            }
        }
        None
    }
}

pub fn get_portable_python_root(app_handle: &AppHandle) -> Result<PathBuf, String> {
    let app_data = app_handle
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?;
    Ok(app_data.join("python_runtime"))
}

pub fn get_portable_python_exe(app_handle: &AppHandle) -> Result<PathBuf, String> {
    let root = get_portable_python_root(app_handle)?;
    let expected = if cfg!(target_os = "windows") {
        root.join("python").join("python.exe")
    } else {
        root.join("python").join("bin").join("python3")
    };
    if expected.exists() {
        return Ok(expected);
    }
    let direct = if cfg!(target_os = "windows") {
        root.join("python.exe")
    } else {
        root.join("bin").join("python3")
    };
    if direct.exists() {
        return Ok(direct);
    }
    Ok(expected)
}

pub fn get_portable_python_download_info() -> Result<(&'static str, &'static str), String> {
    if cfg!(target_os = "windows") {
        Ok((
            "https://github.com/astral-sh/python-build-standalone/releases/download/20241016/cpython-3.11.10%2B20241016-x86_64-pc-windows-msvc-install_only_stripped.tar.gz",
            "cpython-3.11-windows-x64.tar.gz",
        ))
    } else if cfg!(target_os = "macos") {
        if cfg!(target_arch = "aarch64") {
            Ok((
                "https://github.com/astral-sh/python-build-standalone/releases/download/20241016/cpython-3.11.10%2B20241016-aarch64-apple-darwin-install_only_stripped.tar.gz",
                "cpython-3.11-macos-arm64.tar.gz",
            ))
        } else {
            Ok((
                "https://github.com/astral-sh/python-build-standalone/releases/download/20241016/cpython-3.11.10%2B20241016-x86_64-apple-darwin-install_only_stripped.tar.gz",
                "cpython-3.11-macos-x64.tar.gz",
            ))
        }
    } else if cfg!(target_os = "linux") {
        if cfg!(target_arch = "aarch64") {
            Ok((
                "https://github.com/astral-sh/python-build-standalone/releases/download/20241016/cpython-3.11.10%2B20241016-aarch64-unknown-linux-gnu-install_only_stripped.tar.gz",
                "cpython-3.11-linux-arm64.tar.gz",
            ))
        } else {
            Ok((
                "https://github.com/astral-sh/python-build-standalone/releases/download/20241016/cpython-3.11.10%2B20241016-x86_64-unknown-linux-gnu-install_only_stripped.tar.gz",
                "cpython-3.11-linux-x64.tar.gz",
            ))
        }
    } else {
        Err("Unsupported operating system for portable Python.".to_string())
    }
}

// ── Download helper ───────────────────────────────────────────────────────────

async fn download_binary_file_once<F>(
    client: &reqwest::Client,
    url: &str,
    destination_path: &Path,
    on_progress: &mut F,
) -> Result<(), String>
where
    F: FnMut(u64, Option<u64>),
{
    let response = tokio::time::timeout(DOWNLOAD_CHUNK_TIMEOUT, client.get(url).send())
        .await
        .map_err(|_| format!("Timed out connecting to '{}'", url))?
        .map_err(|e| format!("Failed to download '{}': {}", url, e))?;

    if !response.status().is_success() {
        return Err(format!(
            "Failed to download '{}': HTTP {}",
            url,
            response.status()
        ));
    }

    let total = response.content_length();
    let mut downloaded = 0u64;
    on_progress(0, total);

    let temp_path = destination_path.with_extension("download");
    let _ = tokio::fs::remove_file(&temp_path).await;

    let mut file = tokio::fs::File::create(&temp_path)
        .await
        .map_err(|e| format!("Failed to create file: {}", e))?;

    let mut response = response;
    let mut last_emit = Instant::now();
    use tokio::io::AsyncWriteExt;

    loop {
        let chunk_res = tokio::time::timeout(DOWNLOAD_CHUNK_TIMEOUT, response.chunk())
            .await
            .map_err(|_| {
                let _ = std::fs::remove_file(&temp_path);
                format!("Timed out reading data from '{}'", url)
            })?;

        let maybe_chunk = chunk_res.map_err(|e| {
            let _ = std::fs::remove_file(&temp_path);
            format!("Failed to read chunk from '{}': {}", url, e)
        })?;

        let Some(chunk) = maybe_chunk else {
            break;
        };

        file.write_all(&chunk)
            .await
            .map_err(|e| format!("Failed to write chunk: {}", e))?;
        downloaded += chunk.len() as u64;
        if last_emit.elapsed() >= Duration::from_millis(150) {
            on_progress(downloaded, total);
            last_emit = Instant::now();
        }
    }

    file.flush()
        .await
        .map_err(|e| format!("Failed to flush: {}", e))?;
    drop(file);

    if downloaded == 0 {
        let _ = tokio::fs::remove_file(&temp_path).await;
        return Err(format!("Downloaded file from '{}' is empty", url));
    }

    if let Some(expected_total) = total {
        if downloaded < expected_total {
            let _ = tokio::fs::remove_file(&temp_path).await;
            return Err(format!(
                "Incomplete download from '{}' ({} of {} bytes)",
                url, downloaded, expected_total
            ));
        }
    }

    on_progress(downloaded, total.or(Some(downloaded)));

    if destination_path.exists() {
        let _ = tokio::fs::remove_file(destination_path).await;
    }

    tokio::fs::rename(&temp_path, destination_path)
        .await
        .map_err(|e| format!("Failed to rename temp download: {}", e))?;

    Ok(())
}

async fn download_binary_file<F>(
    url: &str,
    destination_path: &Path,
    mut on_progress: F,
) -> Result<(), String>
where
    F: FnMut(u64, Option<u64>),
{
    let client = reqwest::Client::builder()
        .connect_timeout(DOWNLOAD_CONNECT_TIMEOUT)
        .user_agent("QuranRecite2Text/1.0")
        .build()
        .map_err(|e| format!("Failed to create HTTP client: {}", e))?;

    let mut last_err = String::new();
    for attempt in 1..=DOWNLOAD_MAX_ATTEMPTS {
        match download_binary_file_once(&client, url, destination_path, &mut on_progress).await {
            Ok(()) => return Ok(()),
            Err(err) => {
                last_err = err;
                if attempt < DOWNLOAD_MAX_ATTEMPTS {
                    tokio::time::sleep(Duration::from_secs(attempt as u64)).await;
                }
            }
        }
    }

    Err(last_err)
}

// ── Portable Python runtime ───────────────────────────────────────────────────

async fn extract_portable_python_archive(
    app_handle: &AppHandle,
    portable_root: &Path,
    archive_path: &Path,
    file_name: &str,
) -> Result<PathBuf, String> {
    set_status_progress(
        Some(app_handle),
        "Extracting Python 3.11 standalone runtime...",
        22,
        false,
    );

    let root_for_tar = portable_root.to_path_buf();
    let archive_for_tar = archive_path.to_path_buf();
    let file_name_owned = file_name.to_string();

    let extract_res = tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
        let tar_binary = if cfg!(target_os = "windows") {
            let system32_tar = Path::new("C:\\Windows\\System32\\tar.exe");
            if system32_tar.exists() {
                system32_tar.to_string_lossy().to_string()
            } else {
                "tar".to_string()
            }
        } else {
            "tar".to_string()
        };

        // Run in `portable_root` with relative paths to avoid Windows bsdtar issues with non-ASCII profile paths.
        let mut cmd = Command::new(&tar_binary);
        cmd.current_dir(&root_for_tar);
        cmd.args(["-xzf", &file_name_owned, "-C", "."]);
        configure_command_no_window(&mut cmd);

        let output = run_command_with_timeout(&mut cmd, Duration::from_secs(120))
            .ok_or_else(|| "Timed out extracting portable Python runtime".to_string())?;

        let _ = fs::remove_file(&archive_for_tar);

        if !output.status.success() {
            let _ = fs::remove_dir_all(root_for_tar.join("python"));
            return Err(format!(
                "Failed to extract portable Python: {}",
                sanitize_cmd_error(&output)
            ));
        }

        Ok(())
    })
    .await
    .map_err(|e| format!("Failed to join extraction task: {}", e))?;

    extract_res?;

    let portable_exe = get_portable_python_exe(app_handle)?;
    let exe_check = portable_exe.clone();
    let valid_extracted = tauri::async_runtime::spawn_blocking(move || {
        exe_check.exists() && validate_base_python(&exe_check).is_some()
    })
    .await
    .unwrap_or(false);

    if !valid_extracted {
        let _ = fs::remove_dir_all(portable_root.join("python"));
        return Err(format!(
            "Portable Python extracted but executable was not found or invalid at {}",
            portable_exe.to_string_lossy()
        ));
    }

    set_status_progress(
        Some(app_handle),
        "Python 3.11 standalone runtime ready.",
        25,
        false,
    );
    Ok(portable_exe)
}

pub async fn ensure_portable_python_runtime(app_handle: &AppHandle) -> Result<PathBuf, String> {
    let portable_root = get_portable_python_root(app_handle)?;
    let portable_exe = get_portable_python_exe(app_handle)?;
    if portable_exe.exists() {
        let exe_check = portable_exe.clone();
        let valid_existing = tauri::async_runtime::spawn_blocking(move || {
            validate_base_python(&exe_check).is_some()
        })
        .await
        .unwrap_or(false);

        if valid_existing {
            return Ok(portable_exe);
        }
        let python_dir = portable_root.join("python");
        let _ = fs::remove_dir_all(&python_dir);
    }

    fs::create_dir_all(&portable_root).map_err(|e| {
        format!(
            "Failed to create portable Python directory '{}': {}",
            portable_root.to_string_lossy(),
            e
        )
    })?;

    let (url, file_name) = get_portable_python_download_info()?;
    let archive_path = portable_root.join(file_name);

    // If user manually placed the portable Python .tar.gz archive inside `python_runtime/`,
    // extract it directly before attempting any network download.
    if archive_path.is_file() {
        let big_enough = fs::metadata(&archive_path)
            .map(|m| m.len() >= 5_000_000)
            .unwrap_or(false);
        if big_enough {
            if let Ok(exe) =
                extract_portable_python_archive(app_handle, &portable_root, &archive_path, file_name)
                    .await
            {
                return Ok(exe);
            }
        }
        let _ = fs::remove_file(&archive_path);
    }

    set_status_progress(
        Some(app_handle),
        "Connecting to download Python 3.11 standalone...",
        6,
        false,
    );

    download_binary_file(url, &archive_path, |downloaded, total| {
        let (pct, status_text) = if let Some(tot) = total {
            let ratio = (downloaded as f32 / tot as f32).min(1.0);
            let p = 6 + (ratio * 14.0).round() as u8;
            let mb_down = downloaded as f64 / 1_048_576.0;
            let mb_tot = tot as f64 / 1_048_576.0;
            (
                p,
                format!(
                    "Downloading Python 3.11 standalone ({:.1}/{:.1} MB)...",
                    mb_down, mb_tot
                ),
            )
        } else {
            let mb_down = downloaded as f64 / 1_048_576.0;
            let p = (6 + (mb_down / 2.0).round() as u8).min(20);
            (
                p,
                format!("Downloading Python 3.11 standalone ({:.1} MB)...", mb_down),
            )
        };
        set_status_progress(Some(app_handle), &status_text, pct, false);
    })
    .await?;

    extract_portable_python_archive(app_handle, &portable_root, &archive_path, file_name).await
}

// ── Venv ──────────────────────────────────────────────────────────────────────

pub fn get_engine_venv_path(app_handle: &AppHandle) -> Result<PathBuf, String> {
    let app_data = app_handle
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?;
    Ok(app_data.join("python_env"))
}

pub fn get_venv_python_exe(venv_dir: &Path) -> PathBuf {
    if cfg!(target_os = "windows") {
        venv_dir.join("Scripts").join("python.exe")
    } else {
        venv_dir.join("bin").join("python3")
    }
}

fn venv_has_working_pip(python_exe: &Path) -> bool {
    let mut cmd = Command::new(python_exe);
    cmd.args(["-m", "pip", "--version"]);
    cmd.env("PYTHONUTF8", "1");
    configure_command_no_window(&mut cmd);
    match run_command_with_timeout(&mut cmd, Duration::from_secs(15)) {
        Some(out) => out.status.success(),
        None => false,
    }
}

pub fn create_venv_if_missing(app_handle: &AppHandle, base_python: &Path) -> Result<PathBuf, String> {
    let venv_dir = get_engine_venv_path(app_handle)?;
    let python_exe = get_venv_python_exe(&venv_dir);

    if python_exe.exists() {
        if let Some((major, minor, _)) = read_python_version(&python_exe) {
            if python_version_meets_min(major, minor) && venv_has_working_pip(&python_exe) {
                return Ok(venv_dir);
            }
        }
        let _ = fs::remove_dir_all(&venv_dir);
    }

    set_status_progress(
        Some(app_handle),
        "Creating isolated Python environment...",
        26,
        false,
    );

    // Never pass `--system-site-packages`: global user packages (e.g. NumPy 2.x or broken Conda wheels)
    // can shadow or conflict with the aligner's exact runtime requirements.
    let mut cmd = Command::new(base_python);
    cmd.args(["-m", "venv", venv_dir.to_string_lossy().as_ref()]);
    cmd.env("PYTHONUTF8", "1");
    cmd.env("PYTHONIOENCODING", "utf-8");
    configure_command_no_window(&mut cmd);

    let output = run_command_with_timeout(&mut cmd, Duration::from_secs(90))
        .ok_or_else(|| "Timed out creating Python virtual environment".to_string())?;

    if !output.status.success() {
        let _ = fs::remove_dir_all(&venv_dir);
        let mut venv_cmd = Command::new(base_python);
        venv_cmd.args(["-m", "virtualenv", venv_dir.to_string_lossy().as_ref()]);
        venv_cmd.env("PYTHONUTF8", "1");
        venv_cmd.env("PYTHONIOENCODING", "utf-8");
        configure_command_no_window(&mut venv_cmd);
        let venv_output = run_command_with_timeout(&mut venv_cmd, Duration::from_secs(90))
            .ok_or_else(|| "Timed out creating Python virtual environment (virtualenv)".to_string())?;
        if !venv_output.status.success() {
            let _ = fs::remove_dir_all(&venv_dir);
            return Err(format!(
                "Failed to create Python virtual environment: {}",
                sanitize_cmd_error(&venv_output)
            ));
        }
    }

    if !python_exe.exists() {
        return Err(format!(
            "Python environment created but binary not found at {}",
            python_exe.display()
        ));
    }

    if !venv_has_working_pip(&python_exe) {
        let mut ensurepip_cmd = Command::new(&python_exe);
        ensurepip_cmd.args(["-m", "ensurepip", "--upgrade"]);
        ensurepip_cmd.env("PYTHONUTF8", "1");
        configure_command_no_window(&mut ensurepip_cmd);
        let _ = run_command_with_timeout(&mut ensurepip_cmd, Duration::from_secs(45));
        if !venv_has_working_pip(&python_exe) {
            let _ = fs::remove_dir_all(&venv_dir);
            return Err("Created Python virtual environment, but pip is unavailable inside it.".to_string());
        }
    }

    Ok(venv_dir)
}

// ── pip streaming install ─────────────────────────────────────────────────────

fn run_pip_install_streaming<F>(
    python_exe: &Path,
    args: &[&str],
    emit_progress: &F,
    start_pct: u8,
    end_pct: u8,
    context: &str,
) -> Result<(), String>
where
    F: Fn(&str, u8),
{
    let mut cmd = Command::new(python_exe);
    cmd.arg("-m")
        .arg("pip")
        .arg("install")
        .arg("--prefer-binary")
        .arg("--no-compile")
        .arg("--progress-bar")
        .arg("off")
        .arg("--no-input")
        .arg("--timeout")
        .arg("30")
        .arg("--retries")
        .arg("3");
    cmd.args(args);

    cmd.env("PYTHONUNBUFFERED", "1");
    cmd.env("PYTHONUTF8", "1");
    cmd.env("PYTHONIOENCODING", "utf-8");
    cmd.env("PIP_DISABLE_PIP_VERSION_CHECK", "1");
    cmd.env("PIP_NO_INPUT", "1");

    configure_command_no_window(&mut cmd);
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("{}: failed to run pip: {}", context, e))?;

    let stdout = child.stdout.take().ok_or("Failed to capture stdout")?;
    let stderr = child.stderr.take().ok_or("Failed to capture stderr")?;

    let stderr_lines = Arc::new(Mutex::new(Vec::<String>::new()));
    let stderr_lines_clone = Arc::clone(&stderr_lines);
    let stderr_handle = std::thread::spawn(move || {
        let reader = BufReader::new(stderr);
        for line in reader.lines().flatten() {
            if let Ok(mut l) = stderr_lines_clone.lock() {
                l.push(line);
                if l.len() > 80 {
                    let drain = l.len() - 80;
                    l.drain(0..drain);
                }
            }
        }
    });

    let span = end_pct.saturating_sub(start_pct).max(1) as f32;
    let mut step_count: u32 = 0;

    let (tx, rx) = std::sync::mpsc::channel::<String>();
    let stdout_handle = std::thread::spawn(move || {
        let reader = BufReader::new(stdout);
        for line in reader.lines().flatten() {
            if tx.send(line).is_err() {
                break;
            }
        }
    });

    let mut output_lines: Vec<String> = Vec::new();
    let pip_idle_timeout = Duration::from_secs(180);

    loop {
        let line = match rx.recv_timeout(pip_idle_timeout) {
            Ok(l) => l,
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = stdout_handle.join();
                let _ = stderr_handle.join();
                return Err(format!(
                    "{}: pip stalled with no output for 180 seconds.",
                    context
                ));
            }
        };

        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        output_lines.push(trimmed.to_string());
        if output_lines.len() > 80 {
            let drain = output_lines.len() - 80;
            output_lines.drain(0..drain);
        }

        if trimmed.starts_with("Collecting ") {
            step_count += 1;
            let pkg_spec = trimmed.trim_start_matches("Collecting ").trim();
            let pkg_name = pkg_spec
                .split(|c: char| c == '=' || c == '<' || c == '>' || c == '~' || c.is_whitespace())
                .next()
                .unwrap_or(pkg_spec);
            let pct = (start_pct as f32 + (step_count as f32 * 2.5).min(span - 2.0)) as u8;
            emit_progress(&format!("Downloading package: {}...", pkg_name), pct);
        } else if trimmed.starts_with("Downloading ") {
            let file_info = trimmed.trim_start_matches("Downloading ").trim();
            let short_info = if let Some(open_paren) = file_info.find('(') {
                let fname = file_info[..open_paren].trim();
                let size = &file_info[open_paren..];
                let simple_name = fname.split('-').next().unwrap_or(fname);
                format!("{} {}", simple_name, size)
            } else {
                file_info.to_string()
            };
            step_count += 1;
            let pct = (start_pct as f32 + (step_count as f32 * 2.5).min(span - 2.0)) as u8;
            emit_progress(&format!("Downloading: {}...", short_info), pct);
        } else if trimmed.starts_with("Installing collected packages:") {
            emit_progress(
                "Installing downloaded packages into environment...",
                end_pct.saturating_sub(1),
            );
        } else if trimmed.starts_with("Successfully installed ") {
            emit_progress("Packages installed successfully.", end_pct);
        }
    }

    let _ = stdout_handle.join();
    let _ = stderr_handle.join();
    let status = child
        .wait()
        .map_err(|e| format!("{}: failed to wait on pip: {}", context, e))?;

    if !status.success() {
        let err_vec = stderr_lines.lock().map(|l| l.clone()).unwrap_or_default();
        let last_err = if !err_vec.is_empty() {
            err_vec.join("\n")
        } else {
            output_lines.join("\n")
        };
        return Err(format!("{}: {}", context, last_err));
    }

    emit_progress("Python packages ready.", end_pct);
    Ok(())
}

/// Reads a pip requirements file into a list of importable module names,
/// ignoring blank lines, comments, and version specifiers.
fn read_requirement_modules(path: &Path) -> Result<Vec<String>, String> {
    let text = fs::read_to_string(path)
        .map_err(|e| format!("Failed to read requirements file '{}': {}", path.display(), e))?;
    let mut modules = Vec::new();
    for raw_line in text.lines() {
        let line = raw_line.split('#').next().unwrap_or("").trim();
        if line.is_empty() {
            continue;
        }
        let pkg = line
            .split(|c: char| matches!(c, '=' | '<' | '>' | '~' | '!' | '[' | ';' | ' '))
            .next()
            .unwrap_or("")
            .trim();
        if !pkg.is_empty() {
            modules.push(pkg.replace('-', "_"));
        }
    }
    if modules.is_empty() {
        return Err(format!("Requirements file '{}' is empty", path.display()));
    }
    Ok(modules)
}

/// Reads a requirements file as normalized text so fingerprints do not depend
/// on line endings.
fn read_requirements_text(path: &Path) -> Result<String, String> {
    let text = fs::read_to_string(path)
        .map_err(|e| format!("Failed to read requirements file '{}': {}", path.display(), e))?;
    Ok(text.replace("\r\n", "\n").trim().to_string())
}

/// Reads the fingerprint recorded in a marker or override file. Legacy markers
/// (`ok`, or a bare path with no fingerprint line) never match, which is what
/// forces existing installs through setup after an update.
fn marker_fingerprint(path: &Path) -> Option<String> {
    let raw = fs::read_to_string(path).ok()?;
    let token = raw.trim();
    if token.is_empty() {
        None
    } else {
        Some(token.to_string())
    }
}

fn collect_bundled_msvc_dll_dirs(app_handle: &AppHandle) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    let mut push_if_dir = |candidate: PathBuf| {
        let cleaned = clean_windows_path(candidate);
        if cleaned.is_dir() && !dirs.contains(&cleaned) {
            dirs.push(cleaned);
        }
    };

    if let Ok(root) = resolve_project_root(app_handle) {
        push_if_dir(root.join("data").join("bin"));
        push_if_dir(root.join("binaries"));
    }
    if let Ok(res_dir) = app_handle.path().resource_dir() {
        push_if_dir(res_dir.join("data").join("bin"));
        push_if_dir(res_dir.join("binaries"));
    }
    dirs
}

/// Verifies every required Python module can actually be imported.
///
/// On Windows, fresh PCs may lack a global VC++ Redistributable even when the
/// app bundles `msvcp140.dll` / `vcruntime140_1.dll` in `data/bin`. Preloading
/// those bundled DLLs (and copying missing ones into `onnxruntime/capi`)
/// before `__import__("onnxruntime")` avoids spurious verification failures and
/// surfaces the exact Python error message if an import still fails.
fn verify_modules_importable(
    app_handle: &AppHandle,
    python_exe: &Path,
    modules: &[String],
) -> Result<(), String> {
    let modules_json = serde_json::to_string(modules).map_err(|e| e.to_string())?;
    let dll_dirs: Vec<String> = collect_bundled_msvc_dll_dirs(app_handle)
        .into_iter()
        .map(|p| p.to_string_lossy().to_string())
        .collect();
    let dll_dirs_json = serde_json::to_string(&dll_dirs).map_err(|e| e.to_string())?;

    let check_script = format!(
        r#"import ctypes, importlib, importlib.util, os, pathlib, shutil, sys
if sys.platform == "win32":
    dll_names = (
        "vcruntime140.dll",
        "vcruntime140_1.dll",
        "msvcp140.dll",
        "msvcp140_1.dll",
        "msvcp140_2.dll",
        "msvcp140_codecvt_ids.dll",
        "vcomp140.dll",
    )
    bin_dirs = [pathlib.Path(p) for p in {dll_dirs_json} if p and os.path.isdir(p)]
    for bin_dir in bin_dirs:
        if hasattr(os, "add_dll_directory"):
            try:
                os.add_dll_directory(str(bin_dir))
            except Exception:
                pass
        for name in dll_names:
            dll_file = bin_dir / name
            if dll_file.is_file():
                try:
                    ctypes.CDLL(str(dll_file))
                except Exception:
                    pass
    try:
        ort_spec = importlib.util.find_spec("onnxruntime")
        if ort_spec and ort_spec.submodule_search_locations:
            capi_dir = pathlib.Path(list(ort_spec.submodule_search_locations)[0]) / "capi"
            if capi_dir.is_dir():
                for bin_dir in bin_dirs:
                    for name in dll_names:
                        src = bin_dir / name
                        dst = capi_dir / name
                        if src.is_file() and not dst.is_file():
                            try:
                                shutil.copy2(str(src), str(dst))
                            except Exception:
                                pass
    except Exception:
        pass

errors = []
for mod in {modules_json}:
    try:
        importlib.import_module(mod)
    except Exception as exc:
        errors.append(f"{{mod}}: {{type(exc).__name__}}: {{exc}}")
if errors:
    sys.stderr.write(" | ".join(errors) + "\n")
    sys.exit(1)
sys.exit(0)
"#,
        dll_dirs_json = dll_dirs_json,
        modules_json = modules_json
    );

    let mut check_cmd = Command::new(python_exe);
    check_cmd.args(["-c", check_script.as_str()]);
    check_cmd.env("PYTHONUTF8", "1");
    check_cmd.env("PYTHONIOENCODING", "utf-8");
    if cfg!(target_os = "windows") && !dll_dirs.is_empty() {
        let existing_path = std::env::var("PATH").unwrap_or_default();
        let joined_bins = dll_dirs.join(";");
        let new_path = if existing_path.is_empty() {
            joined_bins
        } else {
            format!("{};{}", joined_bins, existing_path)
        };
        check_cmd.env("PATH", new_path);
    }
    configure_command_no_window(&mut check_cmd);

    let output = run_command_with_timeout(&mut check_cmd, Duration::from_secs(60))
        .ok_or_else(|| {
            format!(
                "Timed out after 60s verifying Python imports ({}).",
                modules.join(", ")
            )
        })?;

    if output.status.success() {
        Ok(())
    } else {
        let detail = sanitize_cmd_error(&output);
        if detail.is_empty() {
            Err(format!(
                "Verification exited with code {:?} while importing ({}).",
                output.status.code(),
                modules.join(", ")
            ))
        } else {
            Err(detail)
        }
    }
}

pub fn ensure_dependencies(app_handle: &AppHandle, python_exe: &Path) -> Result<(), String> {
    let requirements_path = resolve_word_timing_requirements(app_handle)?;
    let modules = read_requirement_modules(&requirements_path)?;

    if verify_modules_importable(app_handle, python_exe, &modules).is_ok() {
        set_status_progress(Some(app_handle), "Python packages ready.", 85, false);
        return Ok(());
    }

    set_status_progress(
        Some(app_handle),
        "Resolving dependencies via pip...",
        30,
        false,
    );

    let requirements_str = requirements_path.to_string_lossy().to_string();
    let pip_args = ["-r".to_string(), requirements_str];

    let emit = |msg: &str, pct: u8| {
        set_status_progress(Some(app_handle), msg, pct, false);
    };

    run_pip_install_streaming(
        python_exe,
        &pip_args.iter().map(|s| s.as_str()).collect::<Vec<&str>>(),
        &emit,
        30,
        85,
        "Failed to install Python dependencies",
    )?;

    if let Err(verify_err) = verify_modules_importable(app_handle, python_exe, &modules) {
        return Err(format!(
            "Python dependencies installed, but verification import failed: {}",
            verify_err
        ));
    }

    set_status_progress(
        Some(app_handle),
        "All dependencies installed successfully",
        85,
        false,
    );
    Ok(())
}

// ── Project root & model directory resolution ─────────────────────────────────

/// Strips Windows extended-length path prefixes (`\\?\` / `\\?\UNC\`) so paths
/// shown to users or passed to Python/pip work cleanly in standard shells.
fn clean_windows_path(path: PathBuf) -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        let raw = path.to_string_lossy();
        if let Some(unc_rest) = raw.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{}", unc_rest));
        }
        if let Some(local_rest) = raw.strip_prefix(r"\\?\") {
            return PathBuf::from(local_rest);
        }
    }
    path
}

/// Locates the repository root containing `run.py`.
pub fn resolve_project_root(app_handle: &AppHandle) -> Result<PathBuf, String> {
    // 1. Bundled resources
    if let Ok(res_dir) = app_handle.path().resource_dir() {
        let res_dir = clean_windows_path(res_dir);
        if res_dir.join("run.py").exists() {
            return Ok(res_dir);
        }
    }

    // 2. Dev: walk up from executable
    if let Ok(exe_path) = std::env::current_exe() {
        for ancestor in exe_path.ancestors().skip(1).take(6) {
            if ancestor.join("run.py").exists() {
                return Ok(clean_windows_path(ancestor.to_path_buf()));
            }
            if ancestor.join("app").join("src-tauri").exists() {
                if let Some(parent) = ancestor.parent() {
                    if parent.join("run.py").exists() {
                        return Ok(clean_windows_path(parent.to_path_buf()));
                    }
                }
            }
        }
    }

    // 3. CWD
    if let Ok(cwd) = std::env::current_dir() {
        if cwd.join("run.py").exists() {
            return Ok(clean_windows_path(cwd));
        }
        if let Some(parent) = cwd.parent() {
            if parent.join("run.py").exists() {
                return Ok(clean_windows_path(parent.to_path_buf()));
            }
        }
    }

    Err("Could not locate run.py (QuranReciteToText project root)".to_string())
}

fn onnx_dir_has_valid_models(dir: &Path) -> bool {
    let vad_path = dir.join("silero_vad_half.onnx");
    let zipformer_path = dir.join("zipformer_p_arabic_v3.int8.onnx");
    let vad_ok = fs::metadata(&vad_path)
        .map(|m| m.len() > 500_000)
        .unwrap_or(false);
    let zipformer_ok = fs::metadata(&zipformer_path)
        .map(|m| m.len() > 10_000_000)
        .unwrap_or(false);
    vad_ok && zipformer_ok
}

fn get_app_data_models_dir(app_handle: &AppHandle) -> Result<PathBuf, String> {
    let app_data = app_handle
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?;
    Ok(app_data.join("models"))
}

/// Returns a directory override for `QRT_MODEL_DIR` when models live in `app_data/models`
/// rather than the bundled `project_root/data/onnx`.
fn resolve_model_dir_override(app_handle: &AppHandle, project_root: &Path) -> Option<PathBuf> {
    let bundled_onnx = project_root.join("data").join("onnx");
    if onnx_dir_has_valid_models(&bundled_onnx) {
        return None;
    }
    if let Ok(app_models) = get_app_data_models_dir(app_handle) {
        if onnx_dir_has_valid_models(&app_models) {
            return Some(app_models);
        }
    }
    None
}

fn get_system_python_override_file(app_handle: &AppHandle) -> Result<PathBuf, String> {
    let app_data = app_handle
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?;
    Ok(app_data.join(SYSTEM_PYTHON_OVERRIDE_FILE))
}

fn clear_system_python_override(app_handle: &AppHandle) {
    if let Ok(path) = get_system_python_override_file(app_handle) {
        let _ = fs::remove_file(path);
    }
}

fn write_system_python_override(app_handle: &AppHandle, python_exe: &Path) {
    if let Ok(path) = get_system_python_override_file(app_handle) {
        if let Some(parent) = path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        // Second line pins the requirements revision this interpreter was
        // verified against; `resolve_ready_python_exe` rejects stale overrides
        // so an update re-validates (and re-installs) instead of reusing it.
        let fingerprint = requirements_fingerprint(app_handle).unwrap_or_default();
        let contents = format!("{}\n{}\n", python_exe.to_string_lossy(), fingerprint);
        let _ = fs::write(path, contents.as_bytes());
    }
}

/// Stable FNV-1a 64-bit hash of the requirements text.
///
/// `std::hash::DefaultHasher` is deliberately not used here: its output is not
/// guaranteed stable across Rust releases, which would invalidate every engine
/// venv on a toolchain bump.
fn fingerprint_requirements(text: &str) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in text.as_bytes() {
        hash ^= *byte as u64;
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("fnv1a64:{:016x}", hash)
}

/// Fingerprint of the requirements file bundled with the running app.
fn requirements_fingerprint(app_handle: &AppHandle) -> Option<String> {
    let req_path = resolve_word_timing_requirements(app_handle).ok()?;
    let text = read_requirements_text(&req_path).ok()?;
    Some(fingerprint_requirements(&text))
}

fn resolve_ready_python_exe(app_handle: &AppHandle) -> Option<PathBuf> {
    let expected = requirements_fingerprint(app_handle)?;

    if let Ok(venv_dir) = get_engine_venv_path(app_handle) {
        let venv_python = get_venv_python_exe(&venv_dir);
        if venv_python.exists() && marker_fingerprint(&venv_dir.join(DEPENDENCIES_MARKER)).as_deref() == Some(expected.as_str()) {
            return Some(venv_python);
        }
    }

    if let Ok(override_file) = get_system_python_override_file(app_handle) {
        if let Ok(raw) = fs::read_to_string(&override_file) {
            let mut lines = raw.lines();
            let candidate = PathBuf::from(lines.next().unwrap_or("").trim());
            let recorded = lines.next().unwrap_or("").trim();
            if recorded == expected && candidate.is_file() {
                return Some(candidate);
            }
        }
    }

    None
}

fn try_system_python_with_existing_deps(app_handle: &AppHandle) -> Option<PathBuf> {
    let req_path = resolve_word_timing_requirements(app_handle).ok()?;
    let modules = read_requirement_modules(&req_path).ok()?;
    let sys_py = resolve_system_python()?;
    if verify_modules_importable(app_handle, &sys_py, &modules).is_ok() {
        write_system_python_override(app_handle, &sys_py);
        Some(sys_py)
    } else {
        None
    }
}

// ── Model downloads ───────────────────────────────────────────────────────────

/// Downloads missing ONNX models into `app_data/models`, continuing across both
/// files even if one download fails, and returns manual instructions for any
/// models that could not be fetched.
pub async fn ensure_engine_models(app_handle: &AppHandle) -> Vec<SetupMissingItem> {
    let project_root = match resolve_project_root(app_handle) {
        Ok(root) => root,
        Err(err) => {
            return vec![SetupMissingItem {
                id: "project_root".to_string(),
                title: "Application Resource Directory".to_string(),
                url: String::new(),
                target_path: String::new(),
                target_dir: String::new(),
                instructions: "Reinstall the application so bundled resources (`run.py`) are intact.".to_string(),
                reason: err,
            }];
        }
    };

    let bundled_onnx = project_root.join("data").join("onnx");
    if onnx_dir_has_valid_models(&bundled_onnx) {
        return Vec::new();
    }

    // Store downloaded models in writable `app_data/models` so non-admin installs in
    // Program Files / /usr/lib never fail with permission errors.
    let target_dir = match get_app_data_models_dir(app_handle) {
        Ok(d) => d,
        Err(err) => {
            return vec![SetupMissingItem {
                id: "models_dir".to_string(),
                title: "Speech Models Folder".to_string(),
                url: String::new(),
                target_path: String::new(),
                target_dir: String::new(),
                instructions: "Check write permissions for the application data directory.".to_string(),
                reason: format!("Failed to resolve models dir: {}", err),
            }];
        }
    };

    if let Err(err) = fs::create_dir_all(&target_dir) {
        return vec![SetupMissingItem {
            id: "models_dir".to_string(),
            title: "Speech Models Folder".to_string(),
            url: String::new(),
            target_path: target_dir.to_string_lossy().to_string(),
            target_dir: target_dir.to_string_lossy().to_string(),
            instructions: format!(
                "Create folder '{}' with write permissions and retry setup.",
                target_dir.to_string_lossy()
            ),
            reason: format!("Failed to create models dir: {}", err),
        }];
    }

    let mut missing: Vec<SetupMissingItem> = Vec::new();
    let target_dir_str = target_dir.to_string_lossy().to_string();

    let vad_path = target_dir.join("silero_vad_half.onnx");
    let vad_url = "https://raw.githubusercontent.com/snakers4/silero-vad/1e261b036686cd0017d500ee96acd1c4ba572a9d/src/silero_vad/data/silero_vad_half.onnx";
    let needs_vad = match fs::metadata(&vad_path) {
        Ok(m) => m.len() <= 500_000,
        Err(_) => true,
    };
    if needs_vad {
        set_status_progress(
            Some(app_handle),
            "Downloading Silero VAD speech detector (~1.3 MB)...",
            86,
            false,
        );
        if let Err(err) = download_binary_file(vad_url, &vad_path, |_, _| {}).await {
            missing.push(SetupMissingItem {
                id: "silero_vad".to_string(),
                title: "Silero VAD Speech Detector (~1.3 MB)".to_string(),
                url: vad_url.to_string(),
                target_path: vad_path.to_string_lossy().to_string(),
                target_dir: target_dir_str.clone(),
                instructions: format!(
                    "Download 'silero_vad_half.onnx' in your browser and place it inside '{}', then click Retry Setup.",
                    target_dir_str
                ),
                reason: err,
            });
        }
    }

    let zipformer_path = target_dir.join("zipformer_p_arabic_v3.int8.onnx");
    let zipformer_url = "https://github.com/Iam-Muslim/Natlu/releases/download/models-latest/zipformer_p_arabic_v3.int8.onnx";
    let needs_zipformer = match fs::metadata(&zipformer_path) {
        Ok(m) => m.len() <= 10_000_000,
        Err(_) => true,
    };
    if needs_zipformer {
        let stale_temp = zipformer_path.with_extension("download");
        let _ = fs::remove_file(&stale_temp);

        set_status_progress(
            Some(app_handle),
            "Downloading Zipformer acoustic model (~72 MB)...",
            88,
            false,
        );
        if let Err(err) = download_binary_file(zipformer_url, &zipformer_path, |downloaded, total| {
            let (pct, status_text) = if let Some(tot) = total {
                let ratio = (downloaded as f32 / tot as f32).min(1.0);
                let p = 88 + (ratio * 10.0).round() as u8;
                let mb_down = downloaded as f64 / 1_048_576.0;
                let mb_tot = tot as f64 / 1_048_576.0;
                (
                    p.min(98),
                    format!(
                        "Downloading Zipformer acoustic model ({:.1}/{:.1} MB)...",
                        mb_down, mb_tot
                    ),
                )
            } else {
                let mb_down = downloaded as f64 / 1_048_576.0;
                (
                    89,
                    format!("Downloading Zipformer acoustic model ({:.1} MB)...", mb_down),
                )
            };
            set_status_progress(Some(app_handle), &status_text, pct, false);
        })
        .await
        {
            missing.push(SetupMissingItem {
                id: "zipformer_model".to_string(),
                title: "Zipformer Arabic Speech Model (~72 MB)".to_string(),
                url: zipformer_url.to_string(),
                target_path: zipformer_path.to_string_lossy().to_string(),
                target_dir: target_dir_str.clone(),
                instructions: format!(
                    "Download 'zipformer_p_arabic_v3.int8.onnx' in your browser and place it inside '{}', then click Retry Setup.",
                    target_dir_str
                ),
                reason: err,
            });
        }
    }

    missing
}

// ── Environment check ─────────────────────────────────────────────────────────

pub fn is_environment_fully_installed(app_handle: &AppHandle) -> bool {
    let project_root = match resolve_project_root(app_handle) {
        Ok(r) => r,
        Err(_) => return false,
    };
    let bundled_onnx = project_root.join("data").join("onnx");
    let models_ok = onnx_dir_has_valid_models(&bundled_onnx)
        || get_app_data_models_dir(app_handle)
            .map(|d| onnx_dir_has_valid_models(&d))
            .unwrap_or(false);

    models_ok && resolve_ready_python_exe(app_handle).is_some()
}

// ── Engine initialization (QuranCaption pattern) ──────────────────────────────

async fn setup_python_and_deps(
    app_handle: &AppHandle,
    missing_items: &mut Vec<SetupMissingItem>,
) -> Option<PathBuf> {
    // Fast path: isolated venv already completed on this machine
    if let Ok(venv_dir) = get_engine_venv_path(app_handle) {
        let venv_exe = get_venv_python_exe(&venv_dir);
        let marker = venv_dir.join(DEPENDENCIES_MARKER);
        let marker_current = requirements_fingerprint(app_handle)
            .map(|fp| marker_fingerprint(&marker).as_deref() == Some(fp.as_str()))
            .unwrap_or(false);
        if venv_exe.exists() && marker_current {
            clear_system_python_override(app_handle);
            set_status_progress(Some(app_handle), "Python runtime and packages ready.", 85, false);
            return Some(venv_exe);
        }
    }

    // Check if the user already has a validated 64-bit Python 3.10-3.12 with all aligner packages installed
    let portable_exe = get_portable_python_exe(app_handle).ok();
    let portable_already_present = portable_exe.as_ref().map(|p| p.exists()).unwrap_or(false);
    if !portable_already_present {
        set_status_progress(
            Some(app_handle),
            "Checking existing Python environment & dependencies...",
            7,
            false,
        );
        let app_for_sys = app_handle.clone();
        if let Ok(Some(existing_py)) =
            tauri::async_runtime::spawn_blocking(move || try_system_python_with_existing_deps(&app_for_sys)).await
        {
            *lock_or_recover!(STATE.python_exe) = existing_py.to_string_lossy().to_string();
            set_status_progress(
                Some(app_handle),
                "Using existing Python environment with installed dependencies.",
                85,
                false,
            );
            return Some(existing_py);
        }
    }

    // Otherwise provision deterministic portable Python 3.11 (or extract user-placed archive),
    // falling back to a validated system Python if download fails.
    let base_python = match ensure_portable_python_runtime(app_handle).await {
        Ok(portable) => portable,
        Err(portable_err) => {
            set_status_progress(
                Some(app_handle),
                "Portable Python download failed; checking system Python...",
                20,
                false,
            );
            let sys_fallback = tauri::async_runtime::spawn_blocking(resolve_system_python)
                .await
                .unwrap_or(None);
            match sys_fallback {
                Some(sys_py) => sys_py,
                None => {
                    if let (Ok(portable_root), Ok((url, file_name))) = (
                        get_portable_python_root(app_handle),
                        get_portable_python_download_info(),
                    ) {
                        let _ = fs::create_dir_all(&portable_root);
                        let target_path = portable_root.join(file_name);
                        missing_items.push(SetupMissingItem {
                            id: "portable_python".to_string(),
                            title: "Portable Python 3.11 Runtime (~19 MB)".to_string(),
                            url: url.to_string(),
                            target_path: target_path.to_string_lossy().to_string(),
                            target_dir: portable_root.to_string_lossy().to_string(),
                            instructions: format!(
                                "Download '{}' and place it inside '{}', OR install 64-bit Python 3.11 from python.org, then click Retry Setup.",
                                file_name,
                                portable_root.to_string_lossy()
                            ),
                            reason: portable_err,
                        });
                    }
                    return None;
                }
            }
        }
    };

    // Create isolated venv (offload blocking process calls off Tokio runtime)
    let app_for_venv = app_handle.clone();
    let base_for_venv = base_python.clone();
    let venv_res = tauri::async_runtime::spawn_blocking(move || {
        create_venv_if_missing(&app_for_venv, &base_for_venv)
    })
    .await
    .map_err(|e| format!("Failed to join venv task: {}", e))
    .and_then(|r| r);

    let venv_dir = match venv_res {
        Ok(dir) => dir,
        Err(venv_err) => {
            let app_for_sys = app_handle.clone();
            if let Ok(Some(existing_py)) =
                tauri::async_runtime::spawn_blocking(move || try_system_python_with_existing_deps(&app_for_sys)).await
            {
                *lock_or_recover!(STATE.python_exe) = existing_py.to_string_lossy().to_string();
                return Some(existing_py);
            }
            let target_dir = get_engine_venv_path(app_handle)
                .map(|p| p.to_string_lossy().to_string())
                .unwrap_or_default();
            missing_items.push(SetupMissingItem {
                id: "python_venv".to_string(),
                title: "Python Virtual Environment".to_string(),
                url: "https://www.python.org/downloads/".to_string(),
                target_path: target_dir.clone(),
                target_dir,
                instructions: "Install 64-bit Python 3.11 (ensure venv is enabled) and click Retry Setup.".to_string(),
                reason: venv_err,
            });
            return None;
        }
    };

    let venv_python_exe = get_venv_python_exe(&venv_dir);
    *lock_or_recover!(STATE.python_exe) = venv_python_exe.to_string_lossy().to_string();

    // pip install with streaming progress (offload blocking I/O off Tokio runtime)
    let app_for_deps = app_handle.clone();
    let py_for_deps = venv_python_exe.clone();
    let deps_res = tauri::async_runtime::spawn_blocking(move || {
        ensure_dependencies(&app_for_deps, &py_for_deps)
    })
    .await
    .map_err(|e| format!("Failed to join dependency install task: {}", e))
    .and_then(|r| r);

    if let Err(deps_err) = deps_res {
        // Fallback: if user already installed required packages into a validated system Python, use it
        let app_for_sys = app_handle.clone();
        if let Ok(Some(existing_py)) =
            tauri::async_runtime::spawn_blocking(move || try_system_python_with_existing_deps(&app_for_sys)).await
        {
            *lock_or_recover!(STATE.python_exe) = existing_py.to_string_lossy().to_string();
            set_status_progress(
                Some(app_handle),
                "Using existing Python environment with installed dependencies.",
                85,
                false,
            );
            return Some(existing_py);
        }

        let clean_py_path = clean_windows_path(venv_python_exe.clone())
            .to_string_lossy()
            .to_string();
        let clean_venv_dir = clean_windows_path(venv_dir.clone())
            .to_string_lossy()
            .to_string();
        let req_path = resolve_word_timing_requirements(app_handle)
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_else(|_| "word_timing_requirements.txt".to_string());
        missing_items.push(SetupMissingItem {
            id: "python_deps".to_string(),
            title: "Python Packages".to_string(),
            url: "https://pypi.org/".to_string(),
            target_path: clean_py_path.clone(),
            target_dir: clean_venv_dir,
            instructions: format!(
                "Run: \"{}\" -m pip install -r \"{}\", then click Retry Setup.",
                clean_py_path, req_path
            ),
            reason: deps_err,
        });
        return None;
    }

    // The marker records which requirements revision is installed, so the next
    // release can tell an up-to-date venv from one that is merely populated.
    let marker_value = match requirements_fingerprint(app_handle) {
        Some(fp) => fp,
        None => {
            missing_items.push(SetupMissingItem {
                id: "deps_marker".to_string(),
                title: "Environment Marker File".to_string(),
                url: String::new(),
                target_path: venv_dir.join(DEPENDENCIES_MARKER).to_string_lossy().to_string(),
                target_dir: venv_dir.to_string_lossy().to_string(),
                instructions: "Reinstall the application so bundled requirements are intact, then click Retry Setup.".to_string(),
                reason: "Could not read `word_timing_requirements.txt` to fingerprint the installed packages.".to_string(),
            });
            return None;
        }
    };

    if let Err(err) = fs::write(venv_dir.join(DEPENDENCIES_MARKER), marker_value.as_bytes()) {
        missing_items.push(SetupMissingItem {
            id: "deps_marker".to_string(),
            title: "Environment Marker File".to_string(),
            url: String::new(),
            target_path: venv_dir.join(DEPENDENCIES_MARKER).to_string_lossy().to_string(),
            target_dir: venv_dir.to_string_lossy().to_string(),
            instructions: format!("Check write permissions for '{}'.", venv_dir.to_string_lossy()),
            reason: format!("Failed to write dependency marker: {}", err),
        });
        return None;
    }

    clear_system_python_override(app_handle);
    Some(venv_python_exe)
}

async fn run_engine_setup_steps(
    app_handle: &AppHandle,
) -> Result<(), (String, Vec<SetupMissingItem>)> {
    let mut missing_items: Vec<SetupMissingItem> = Vec::new();

    // Step 1-3: Python runtime & packages (never aborts model downloads below if this fails)
    let ready_python = setup_python_and_deps(app_handle, &mut missing_items).await;

    // Step 4: Bootstrap DLLs on Windows if Python runtime + deps succeeded
    if let Some(ref py_exe) = ready_python {
        if cfg!(target_os = "windows") {
            if let Ok(project_root) = resolve_project_root(app_handle) {
                let run_script = project_root.join("run.py");
                if run_script.exists() {
                    let py_for_boot = py_exe.clone();
                    let root_for_boot = project_root.clone();
                    let _ = tauri::async_runtime::spawn_blocking(move || {
                        let mut init_cmd = Command::new(&py_for_boot);
                        init_cmd.arg(&run_script).arg("--help");
                        init_cmd.current_dir(&root_for_boot);
                        init_cmd.env("PYTHONUTF8", "1");
                        init_cmd.env("PYTHONIOENCODING", "utf-8");
                        configure_command_no_window(&mut init_cmd);
                        let _ = run_command_with_timeout(&mut init_cmd, Duration::from_secs(30));
                    })
                    .await;
                }
            }
        }
    }

    // Step 5: Always continue downloading/verifying ONNX models even if Python setup failed
    let mut model_missing = ensure_engine_models(app_handle).await;
    missing_items.append(&mut model_missing);

    if missing_items.is_empty() {
        return Ok(());
    }

    let names: Vec<&str> = missing_items.iter().map(|m| m.title.as_str()).collect();
    let summary = format!(
        "Could not complete automatic setup for: {}. All other components were processed — follow the manual steps below, then click Retry Setup.",
        names.join(", ")
    );
    Err((summary, missing_items))
}

/// Initializes the Python environment. No server is started.
/// After this, the engine is "ready" — the UI can invoke `run_align`.
///
/// `force = false` (normal app boot) takes a fast path when the environment
/// is already installed: no interpreter probing, no pip audit, no bootstrap
/// spawns. `force = true` (install/repair flows) always performs the full
/// verification.
pub async fn start_engine(app_handle: AppHandle, force: bool) -> Result<(), String> {
    if !force && is_environment_fully_installed(&app_handle) {
        if let Some(ready_py) = resolve_ready_python_exe(&app_handle) {
            *lock_or_recover!(STATE.python_exe) = ready_py.to_string_lossy().to_string();
            set_status_progress(Some(&app_handle), "Alignment Engine Ready", 100, true);
            return Ok(());
        }
    }

    let _guard = SETUP_LOCK.lock().await;

    // Re-check after acquiring the lock: another concurrent `start_engine` may have just finished it.
    if !force && is_environment_fully_installed(&app_handle) {
        if let Some(ready_py) = resolve_ready_python_exe(&app_handle) {
            *lock_or_recover!(STATE.python_exe) = ready_py.to_string_lossy().to_string();
            set_status_progress(Some(&app_handle), "Alignment Engine Ready", 100, true);
            return Ok(());
        }
    }

    reset_setup_state(Some(&app_handle), "Preparing Python runtime...", 5);

    match run_engine_setup_steps(&app_handle).await {
        Ok(()) => {
            set_status_progress(Some(&app_handle), "Alignment Engine Ready", 100, true);
            Ok(())
        }
        Err((err, missing_items)) => {
            set_status_error_with_items(&app_handle, &err, missing_items);
            Err(err)
        }
    }
}

// ── Alignment — direct process execution ──────────────────────────────────────

/// Extracts the final JSON payload from stdout.
///
/// The aligner prints exactly one JSON object as its last line on stdout
/// (progress goes to stderr); any earlier diagnostics are ignored. The payload
/// must carry an `error` or aligned data (`surahs`/`segments`).
fn extract_json_payload(stdout_buffer: &str) -> Result<serde_json::Value, String> {
    for line in stdout_buffer.lines().rev() {
        let trimmed = line.trim();
        if (trimmed.starts_with('{') && trimmed.ends_with('}'))
            || (trimmed.starts_with('[') && trimmed.ends_with(']'))
        {
            if let Ok(val) = serde_json::from_str::<serde_json::Value>(trimmed) {
                if val.get("surahs").is_some()
                    || val.get("segments").is_some()
                    || val.get("error").is_some()
                {
                    return Ok(val);
                }
            }
        }
    }
    Err("Aligner script returned no JSON output".to_string())
}

/// Freezes or thaws every thread in the running alignment worker.
///
/// Pausing at the OS level is the only way to stop the engine at *any* point
/// (VAD, ASR, CTC alignment, Quran matching or model warm-up) without losing
/// partial state: the Python process keeps its memory, models and in-flight
/// computations untouched, and simply continues when resumed.
#[cfg(target_os = "windows")]
fn set_process_suspended(pid: u32, suspend: bool) -> Result<(), String> {
    use std::ffi::c_void;

    type Handle = *mut c_void;
    const PROCESS_SUSPEND_RESUME: u32 = 0x0800;

    #[link(name = "kernel32")]
    extern "system" {
        fn OpenProcess(desired_access: u32, inherit_handle: i32, process_id: u32) -> Handle;
        fn CloseHandle(handle: Handle) -> i32;
    }

    #[link(name = "ntdll")]
    extern "system" {
        fn NtSuspendProcess(process_handle: Handle) -> i32;
        fn NtResumeProcess(process_handle: Handle) -> i32;
    }

    unsafe {
        let handle = OpenProcess(PROCESS_SUSPEND_RESUME, 0, pid);
        if handle.is_null() {
            return Err(format!(
                "Could not open the alignment process (PID {}): {}",
                pid,
                std::io::Error::last_os_error()
            ));
        }
        let status = if suspend {
            NtSuspendProcess(handle)
        } else {
            NtResumeProcess(handle)
        };
        let _ = CloseHandle(handle);
        if status < 0 {
            return Err(format!(
                "Could not {} the alignment process (NTSTATUS 0x{:08X}).",
                if suspend { "pause" } else { "resume" },
                status as u32
            ));
        }
        Ok(())
    }
}

#[cfg(unix)]
fn set_process_suspended(pid: u32, suspend: bool) -> Result<(), String> {
    let signal = if suspend {
        libc::SIGSTOP
    } else {
        libc::SIGCONT
    };
    let result = unsafe { libc::kill(pid as libc::pid_t, signal) };
    if result != 0 {
        return Err(format!(
            "Could not {} the alignment process (PID {}): {}",
            if suspend { "pause" } else { "resume" },
            pid,
            std::io::Error::last_os_error()
        ));
    }
    Ok(())
}

#[cfg(not(any(target_os = "windows", unix)))]
fn set_process_suspended(_pid: u32, _suspend: bool) -> Result<(), String> {
    Err("Pause and resume are not supported on this platform.".to_string())
}

fn active_worker_pid(worker: &WarmWorker) -> Option<u32> {
    let lock = lock_or_recover!(worker.child);
    lock.as_ref().map(|child| child.id())
}

/// Pauses the currently running alignment job in place.
///
/// Returns `Ok(false)` when no job is active (for example between two queued
/// files); the frontend then simply holds the queue before starting the next
/// file. `Ok(true)` means the worker process is frozen.
pub fn pause_engine() -> Result<bool, String> {
    let worker = lock_or_recover!(STATE.worker).clone();
    let Some(worker) = worker else {
        return Ok(false);
    };
    if !worker.shared.active_job.load(Ordering::Acquire) {
        return Ok(false);
    }
    if STATE.paused.swap(true, Ordering::AcqRel) {
        return Ok(true);
    }

    let Some(pid) = active_worker_pid(&worker) else {
        STATE.paused.store(false, Ordering::Release);
        return Ok(false);
    };

    if let Err(error) = set_process_suspended(pid, true) {
        STATE.paused.store(false, Ordering::Release);
        return Err(error);
    }
    Ok(true)
}

/// Thaws the alignment worker after [`pause_engine`]. Safe to call repeatedly.
pub fn resume_engine() -> Result<bool, String> {
    if !STATE.paused.swap(false, Ordering::AcqRel) {
        return Ok(false);
    }

    let worker = lock_or_recover!(STATE.worker).clone();
    let Some(worker) = worker else {
        return Ok(false);
    };
    let Some(pid) = active_worker_pid(&worker) else {
        return Ok(false);
    };

    set_process_suspended(pid, false)?;
    Ok(true)
}

fn kill_worker_process(worker: &WarmWorker) {
    STATE.paused.store(false, Ordering::Release);
    worker.shared.cancelled.store(true, Ordering::Release);
    worker.shared.active_job.store(false, Ordering::Release);
    *lock_or_recover!(worker.stdin) = None;
    if let Ok(mut lock) = worker.child.lock() {
        if let Some(mut child) = lock.take() {
            #[cfg(target_os = "windows")]
            {
                let pid = child.id();
                let mut kill_cmd = Command::new("taskkill");
                kill_cmd.args(["/pid", &pid.to_string(), "/T", "/F"]);
                configure_command_no_window(&mut kill_cmd);
                let _ = kill_cmd.output();
            }
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

fn clear_worker_if_id(worker_id: u64) {
    let mut slot = lock_or_recover!(STATE.worker);
    if let Some(ref current) = *slot {
        if current.id == worker_id {
            *slot = None;
        }
    }
}

fn build_worker_command(
    app_handle: &AppHandle,
    fast: bool,
) -> Result<(Command, PathBuf), String> {
    if !is_environment_fully_installed(app_handle) {
        return Err(
            "Local alignment engine is not installed yet. Open Setup to install Python & speech models."
                .to_string(),
        );
    }

    let mut python_exe_str = lock_or_recover!(STATE.python_exe).clone();
    if python_exe_str.is_empty() || !PathBuf::from(&python_exe_str).exists() {
        if let Some(ready_exe) = resolve_ready_python_exe(app_handle) {
            python_exe_str = ready_exe.to_string_lossy().to_string();
            *lock_or_recover!(STATE.python_exe) = python_exe_str.clone();
        }
    }
    if python_exe_str.is_empty() {
        return Err("Python environment not ready. Please complete engine setup first.".to_string());
    }
    let python_exe = PathBuf::from(&python_exe_str);
    if !python_exe.exists() {
        return Err(format!("Python executable not found: {}", python_exe_str));
    }

    let project_root = resolve_project_root(app_handle)?;
    let model_dir_override = resolve_model_dir_override(app_handle, &project_root);
    let script_py = resolve_aligner_script(app_handle)?;

    let cmd_args: Vec<String> = vec![
        script_py.to_string_lossy().to_string(),
        "--worker".to_string(),
        if fast { "--fast" } else { "--no-fast" }.to_string(),
    ];

    let path_var = std::env::var("PATH").unwrap_or_default();
    let sep = if cfg!(target_os = "windows") { ";" } else { ":" };
    let data_bin_dir = project_root.join("data").join("bin");
    let new_path = if data_bin_dir.exists() {
        format!("{}{}{}", data_bin_dir.to_string_lossy(), sep, path_var)
    } else {
        path_var
    };

    let src_dir = project_root.join("src");
    let existing_ppath = std::env::var("PYTHONPATH").unwrap_or_default();
    let python_path = if existing_ppath.is_empty() {
        format!(
            "{}{}{}",
            project_root.to_string_lossy(),
            sep,
            src_dir.to_string_lossy()
        )
    } else {
        format!(
            "{}{}{}{}{}",
            project_root.to_string_lossy(),
            sep,
            src_dir.to_string_lossy(),
            sep,
            existing_ppath
        )
    };

    let mut cmd = Command::new(&python_exe);
    cmd.args(&cmd_args);
    cmd.current_dir(&project_root);
    cmd.env("PATH", &new_path);
    cmd.env("PYTHONUNBUFFERED", "1");
    cmd.env("PYTHONIOENCODING", "utf-8");
    cmd.env("PYTHONUTF8", "1");
    cmd.env("PYTHONFAULTHANDLER", "1");
    cmd.env("PYTHONPATH", &python_path);
    cmd.env("QURAN_PROJECT_ROOT", project_root.to_string_lossy().as_ref());
    if let Some(ref model_dir) = model_dir_override {
        cmd.env("QRT_MODEL_DIR", model_dir.to_string_lossy().as_ref());
    }
    cmd.env("OMP_WAIT_POLICY", "PASSIVE");
    cmd.env("KMP_BLOCKTIME", "0");
    cmd.env("PIP_DISABLE_PIP_VERSION_CHECK", "1");
    cmd.stdin(Stdio::piped());
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());
    configure_command_no_window(&mut cmd);

    Ok((cmd, script_py))
}

fn is_worker_alive(worker: &WarmWorker) -> bool {
    let mut lock = lock_or_recover!(worker.child);
    match *lock {
        Some(ref mut child) => matches!(child.try_wait(), Ok(None)),
        None => false,
    }
}

fn spawn_warm_worker(app_handle: &AppHandle, fast: bool) -> Result<Arc<WarmWorker>, String> {
    let (mut cmd, _script_py) = build_worker_command(app_handle, fast)?;
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to spawn Python segmenter worker: {}", e))?;

    let stdin_stream = child.stdin.take().ok_or("Failed to capture worker stdin")?;
    let stdout_stream = child.stdout.take().ok_or("Failed to capture worker stdout")?;
    let stderr_stream = child.stderr.take().ok_or("Failed to capture worker stderr")?;

    let (resp_tx, resp_rx) = mpsc::channel::<String>();
    let shared = Arc::new(WorkerShared {
        active_job: AtomicBool::new(false),
        warm_ready: AtomicBool::new(false),
        cancelled: AtomicBool::new(false),
        stderr_lines: Mutex::new(Vec::new()),
    });

    let worker_id = STATE.worker_seq.fetch_add(1, Ordering::Relaxed);
    let worker = Arc::new(WarmWorker {
        id: worker_id,
        app_handle: Mutex::new(app_handle.clone()),
        child: Mutex::new(Some(child)),
        stdin: Mutex::new(Some(stdin_stream)),
        resp_rx: Mutex::new(Some(resp_rx)),
        shared: Arc::clone(&shared),
    });

    // Long-lived stderr forwarder: marks `warm_ready` on "ready" and forwards active-job events.
    let worker_for_stderr = Arc::clone(&worker);
    std::thread::spawn(move || {
        let reader = BufReader::new(stderr_stream);
        for line in reader.lines().flatten() {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            if let Some(json_str) = trimmed.strip_prefix("STATUS:") {
                if let Ok(status_data) = serde_json::from_str::<serde_json::Value>(json_str) {
                    if status_data.get("step").and_then(|s| s.as_str()) == Some("ready") {
                        worker_for_stderr.shared.warm_ready.store(true, Ordering::Release);
                    }
                    if worker_for_stderr.shared.active_job.load(Ordering::Acquire)
                        && !worker_for_stderr.shared.cancelled.load(Ordering::Acquire)
                    {
                        let handle = lock_or_recover!(worker_for_stderr.app_handle).clone();
                        let _ = handle.emit(
                            "align-event",
                            serde_json::json!({"type": "progress", "data": status_data}),
                        );
                    }
                }
            } else {
                {
                    let mut l = lock_or_recover!(worker_for_stderr.shared.stderr_lines);
                    l.push(trimmed.to_string());
                    if l.len() > 120 {
                        let drain = l.len() - 120;
                        l.drain(0..drain);
                    }
                }
                if worker_for_stderr.shared.active_job.load(Ordering::Acquire)
                    && !worker_for_stderr.shared.cancelled.load(Ordering::Acquire)
                {
                    let handle = lock_or_recover!(worker_for_stderr.app_handle).clone();
                    let _ = handle.emit(
                        "align-event",
                        serde_json::json!({"type": "stderr", "text": trimmed}),
                    );
                }
            }
        }
    });

    // Long-lived stdout reader: pushes each single-line job JSON response to resp_rx.
    std::thread::spawn(move || {
        let reader = BufReader::new(stdout_stream);
        for line in reader.lines().flatten() {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            if resp_tx.send(trimmed.to_string()).is_err() {
                break;
            }
        }
    });

    *lock_or_recover!(STATE.worker) = Some(Arc::clone(&worker));
    Ok(worker)
}

fn acquire_idle_or_new_worker(app_handle: &AppHandle, fast: bool) -> Result<(Arc<WarmWorker>, bool), String> {
    let _guard = lock_or_recover!(WORKER_LOCK);
    let existing = lock_or_recover!(STATE.worker).clone();
    if let Some(worker) = existing {
        if worker.shared.active_job.load(Ordering::Acquire) {
            // Cancel an in-flight previous job before launching the replacement.
            *lock_or_recover!(STATE.worker) = None;
            kill_worker_process(&worker);
        } else if is_worker_alive(&worker) {
            *lock_or_recover!(worker.app_handle) = app_handle.clone();
            return Ok((worker, true));
        } else {
            clear_worker_if_id(worker.id);
        }
    }
    let worker = spawn_warm_worker(app_handle, fast)?;
    Ok((worker, false))
}

/// Pre-warms the persistent Python alignment worker in the background (non-blocking).
/// Safe to call repeatedly when opening the Align dialog; no-ops if already warm or busy.
pub fn warm_align_engine(app_handle: AppHandle, fast: bool) -> Result<(), String> {
    if !is_environment_fully_installed(&app_handle) {
        return Ok(());
    }
    let _guard = lock_or_recover!(WORKER_LOCK);
    let existing = lock_or_recover!(STATE.worker).clone();
    if let Some(worker) = existing {
        if is_worker_alive(&worker) {
            return Ok(());
        }
        clear_worker_if_id(worker.id);
    }
    let _ = spawn_warm_worker(&app_handle, fast)?;
    Ok(())
}

/// Dispatches an alignment job to the persistent warm Python worker (spawning it if needed)
/// and streams output as `align-event` Tauri events.
pub fn run_alignment(
    app_handle: AppHandle,
    audio_path: Option<String>,
    fast: bool,
    qiraat: Option<String>,
    letter_timing: Option<bool>,
) -> Result<(), String> {
    let audio_path = audio_path.ok_or("audio_path must be provided.")?;
    let qiraat_clean = qiraat
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_lowercase)
        .unwrap_or_else(|| "hafs".to_string());

    let display_target = PathBuf::from(&audio_path)
        .file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .to_string();
    let target_path = audio_path.clone();

    let _ = app_handle.emit(
        "align-event",
        serde_json::json!({
            "type": "start",
            "audio": display_target,
        }),
    );

    let (mut worker, mut reused) = acquire_idle_or_new_worker(&app_handle, fast)?;

    let job_line = serde_json::json!({
        "audio_path": audio_path,
        "fast": fast,
        "qiraat": qiraat_clean,
        "letters": letter_timing.unwrap_or(true),
    })
    .to_string()
        + "\n";

    // Prepare worker state and write job request; if an idle worker just exited (e.g. idle timeout),
    // cleanly respawn once and submit.
    for attempt in 0..2 {
        lock_or_recover!(worker.shared.stderr_lines).clear();
        worker.shared.cancelled.store(false, Ordering::Release);
        worker.shared.active_job.store(true, Ordering::Release);

        // Drain any stale leftover messages before writing the new job.
        if let Some(ref rx) = *lock_or_recover!(worker.resp_rx) {
            while rx.try_recv().is_ok() {}
        }

        let is_ready = worker.shared.warm_ready.load(Ordering::Acquire);
        let (init_pct, init_msg) = if is_ready {
            (10, "Alignment engine warm — preparing audio…")
        } else if reused {
            (6, "Finishing alignment engine warmup…")
        } else {
            (4, "Starting Python alignment engine…")
        };
        let _ = app_handle.emit(
            "align-event",
            serde_json::json!({
                "type": "progress",
                "data": {
                    "stage": "loading",
                    "progress": init_pct,
                    "message": init_msg,
                },
            }),
        );

        let write_ok = {
            let mut stdin_guard = lock_or_recover!(worker.stdin);
            match *stdin_guard {
                Some(ref mut stdin) => stdin
                    .write_all(job_line.as_bytes())
                    .and_then(|_| stdin.flush())
                    .is_ok(),
                None => false,
            }
        };

        if write_ok {
            break;
        }

        worker.shared.active_job.store(false, Ordering::Release);
        clear_worker_if_id(worker.id);
        kill_worker_process(&worker);

        if attempt == 1 {
            return Err("Failed to send alignment request to Python worker".to_string());
        }
        let next = acquire_idle_or_new_worker(&app_handle, fast)?;
        worker = next.0;
        reused = next.1;
    }

    // Take receiver ownership for this job and return it cleanly when the job finishes
    // so subsequent jobs reuse the same warm worker.
    let rx = lock_or_recover!(worker.resp_rx)
        .take()
        .ok_or("Alignment worker channel unavailable")?;

    let app_clone = app_handle.clone();
    std::thread::spawn(move || {
        let recv_result = rx.recv();
        *lock_or_recover!(worker.resp_rx) = Some(rx);
        worker.shared.active_job.store(false, Ordering::Release);

        if worker.shared.cancelled.load(Ordering::Acquire) {
            return;
        }

        match recv_result {
            Ok(line) => {
                match extract_json_payload(&line) {
                    Ok(result_data) => {
                        if let Some(err) = result_data.get("error").and_then(|e| e.as_str()) {
                            let _ = app_clone.emit(
                                "align-event",
                                serde_json::json!({
                                    "type": "error",
                                    "message": err,
                                }),
                            );
                        } else {
                            let _ = app_clone.emit(
                                "align-event",
                                serde_json::json!({
                                    "type": "complete",
                                    "code": 0,
                                    "audio_path": target_path,
                                    "result": result_data,
                                }),
                            );
                        }
                    }
                    Err(err) => {
                        let stderr_text = lock_or_recover!(worker.shared.stderr_lines).join("\n");
                        let msg = if stderr_text.trim().is_empty() {
                            err
                        } else {
                            format!("{} (stderr: {})", err, stderr_text.trim())
                        };
                        let _ = app_clone.emit(
                            "align-event",
                            serde_json::json!({
                                "type": "error",
                                "message": msg,
                            }),
                        );
                    }
                }
            }
            Err(_) => {
                clear_worker_if_id(worker.id);
                let mut exit_code: i32 = -1;
                let wait_deadline = Instant::now() + Duration::from_secs(5);
                loop {
                    let poll_state = {
                        let mut lock = lock_or_recover!(worker.child);
                        match *lock {
                            Some(ref mut child) => child.try_wait(),
                            None => break,
                        }
                    };
                    match poll_state {
                        Ok(Some(status)) => {
                            exit_code = status.code().unwrap_or(-1);
                            break;
                        }
                        Ok(None) => {
                            if Instant::now() >= wait_deadline {
                                kill_worker_process(&worker);
                                break;
                            }
                            std::thread::sleep(Duration::from_millis(25));
                        }
                        Err(_) => break,
                    }
                }
                let stderr_text = lock_or_recover!(worker.shared.stderr_lines).join("\n");
                let _ = app_clone.emit(
                    "align-event",
                    serde_json::json!({
                        "type": "error",
                        "code": exit_code,
                        "message": format!("Python segmenter exited with code {}. {}", exit_code, stderr_text.trim()),
                    }),
                );
            }
        }
    });

    Ok(())
}

// ── Stop / cleanup ────────────────────────────────────────────────────────────

pub fn stop_engine() {
    STATE.paused.store(false, Ordering::Release);
    let worker_opt = {
        let mut slot = lock_or_recover!(STATE.worker);
        slot.take()
    };
    if let Some(worker) = worker_opt {
        kill_worker_process(&worker);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clean_windows_path_strips_extended_prefixes() {
        let local = PathBuf::from(r"\\?\C:\Users\Administrator\AppData\Local\Quran Recite2Text\python\word_timing_requirements.txt");
        let cleaned = clean_windows_path(local);
        #[cfg(target_os = "windows")]
        assert_eq!(
            cleaned,
            PathBuf::from(r"C:\Users\Administrator\AppData\Local\Quran Recite2Text\python\word_timing_requirements.txt")
        );

        let unc = PathBuf::from(r"\\?\UNC\server\share\file.txt");
        let cleaned_unc = clean_windows_path(unc);
        #[cfg(target_os = "windows")]
        assert_eq!(cleaned_unc, PathBuf::from(r"\\server\share\file.txt"));
    }

    #[test]
    fn bundled_requirements_match_exact_aligner_packages() {
        let req_path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("python")
            .join(WORD_TIMING_REQUIREMENTS_NAME);
        let modules = read_requirement_modules(&req_path).expect("requirements readable");
        assert_eq!(
            modules,
            vec![
                "numpy",
                "onnxruntime",
                "numba",
                "miniaudio",
                "scipy",
                "quran_transcript",
                "certifi"
            ]
        );
    }

    /// The app venv and the CLI read different files; a package added to one
    /// must never be missing from the other (that is how `quran_transcript`
    /// disappeared from app installs and broke letter-timing exports).
    #[test]
    fn bundled_requirements_match_root_requirements() {
        let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let bundled = read_requirement_modules(
            &manifest.join("python").join(WORD_TIMING_REQUIREMENTS_NAME),
        )
        .expect("bundled requirements readable");
        let root = read_requirement_modules(&manifest.join("..").join("..").join("requirements.txt"))
            .expect("root requirements readable");
        assert_eq!(bundled, root);
    }

    #[test]
    fn requirement_fingerprint_changes_when_packages_change() {
        let before = "numpy\nonnxruntime\n";
        let after = "numpy\nonnxruntime\nquran-transcript>=0.7.1,<0.8\n";
        assert_eq!(fingerprint_requirements(before), fingerprint_requirements(before));
        assert_ne!(fingerprint_requirements(before), fingerprint_requirements(after));
        assert!(fingerprint_requirements(before).starts_with("fnv1a64:"));
    }

    #[test]
    fn read_requirement_modules_keeps_hyphenated_packages() {
        let path = std::env::temp_dir().join("qrt_requirements_parse_test.txt");
        fs::write(&path, "# comment\r\nquran-transcript>=0.7.1,<0.8  # letters\r\ncertifi>=2023.7.22\r\n")
            .expect("temp requirements writable");
        let modules = read_requirement_modules(&path);
        let _ = fs::remove_file(&path);
        assert_eq!(
            modules.expect("requirements readable"),
            vec!["quran_transcript", "certifi"]
        );
    }
}
