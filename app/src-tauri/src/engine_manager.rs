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

// These limits only end commands that hang. Reaching one throws the runtime or
// the environment away and downloads it again, so they must also fit a cold
// start on a slow disk with an antivirus scanning every file.
const PYTHON_CHECK_TIMEOUT: Duration = Duration::from_secs(30);
const PIP_CHECK_TIMEOUT: Duration = Duration::from_secs(60);
const IMPORT_CHECK_TIMEOUT: Duration = Duration::from_secs(180);
const PYTHON_SETUP_TIMEOUT: Duration = Duration::from_secs(600);
/// pip prints nothing while it downloads one large package, and it gives up by
/// itself when the connection is dead (`--timeout`, `--retries`).
const PIP_SILENCE_TIMEOUT: Duration = Duration::from_secs(30 * 60);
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

// ── Parts ─────────────────────────────────────────────────────────────────────
// Declared after `lock_or_recover!`, which they use.

mod alignment;
mod download;
mod models;
mod packages;
mod process_control;
mod python_runtime;
mod resources;
mod setup;

use download::*;
use models::*;
use packages::*;
use process_control::*;
use python_runtime::*;
use resources::*;

pub use alignment::{pause_engine, resume_engine, warm_align_engine, run_alignment, stop_engine};
pub use setup::{is_environment_fully_installed, start_engine};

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
