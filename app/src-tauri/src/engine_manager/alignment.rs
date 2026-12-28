//! The warm alignment worker: start, run, pause, resume and stop.

use super::*;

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
