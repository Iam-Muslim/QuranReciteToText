//! Prepares the engine: Python, packages and models.

use super::*;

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
    force: bool,
) -> Option<PathBuf> {
    // Fast path: isolated venv already completed on this machine. A repair does
    // not trust the marker alone: a package may have been damaged since.
    if let Ok(venv_dir) = get_engine_venv_path(app_handle) {
        let venv_exe = get_venv_python_exe(&venv_dir);
        let marker = venv_dir.join(DEPENDENCIES_MARKER);
        let marker_current = requirements_fingerprint(app_handle)
            .map(|fp| marker_fingerprint(&marker).as_deref() == Some(fp.as_str()))
            .unwrap_or(false);
        if venv_exe.exists() && marker_current && (!force || venv_packages_work(app_handle, &venv_exe).await) {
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
    force: bool,
) -> Result<(), (String, Vec<SetupMissingItem>)> {
    let mut missing_items: Vec<SetupMissingItem> = Vec::new();

    // Step 1-3: Python runtime & packages (never aborts model downloads below if this fails)
    let ready_python = setup_python_and_deps(app_handle, &mut missing_items, force).await;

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

    match run_engine_setup_steps(&app_handle, force).await {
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
