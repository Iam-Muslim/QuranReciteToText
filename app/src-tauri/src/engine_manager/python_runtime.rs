//! Finds a usable Python, or sets up the portable one and the virtual environment.

use super::*;

// ── Python resolution ─────────────────────────────────────────────────────────

/// Runs a command with a hard timeout, capturing stdout/stderr.
///
/// Drains stdout and stderr concurrently on reader threads so pipes never
/// deadlock on large output, and kills the child if the timeout expires.
pub(super) fn run_command_with_timeout(cmd: &mut Command, timeout: Duration) -> Option<std::process::Output> {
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
    let output = run_command_with_timeout(&mut cmd, PYTHON_CHECK_TIMEOUT)?;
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
    let output = run_command_with_timeout(&mut cmd, PYTHON_CHECK_TIMEOUT)?;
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

        let output = run_command_with_timeout(&mut cmd, PYTHON_SETUP_TIMEOUT)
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
    match run_command_with_timeout(&mut cmd, PIP_CHECK_TIMEOUT) {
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

    let output = run_command_with_timeout(&mut cmd, PYTHON_SETUP_TIMEOUT)
        .ok_or_else(|| "Timed out creating Python virtual environment".to_string())?;

    if !output.status.success() {
        let _ = fs::remove_dir_all(&venv_dir);
        let mut venv_cmd = Command::new(base_python);
        venv_cmd.args(["-m", "virtualenv", venv_dir.to_string_lossy().as_ref()]);
        venv_cmd.env("PYTHONUTF8", "1");
        venv_cmd.env("PYTHONIOENCODING", "utf-8");
        configure_command_no_window(&mut venv_cmd);
        let venv_output = run_command_with_timeout(&mut venv_cmd, PYTHON_SETUP_TIMEOUT)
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
        let _ = run_command_with_timeout(&mut ensurepip_cmd, PYTHON_SETUP_TIMEOUT);
        if !venv_has_working_pip(&python_exe) {
            let _ = fs::remove_dir_all(&venv_dir);
            return Err("Created Python virtual environment, but pip is unavailable inside it.".to_string());
        }
    }

    Ok(venv_dir)
}
