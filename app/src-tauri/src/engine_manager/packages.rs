//! Installs the Python packages of the aligner and checks that they load.

use super::*;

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

    loop {
        let line = match rx.recv_timeout(PIP_SILENCE_TIMEOUT) {
            Ok(l) => l,
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = stdout_handle.join();
                let _ = stderr_handle.join();
                return Err(format!(
                    "{}: pip stalled with no output for {} minutes.",
                    context,
                    PIP_SILENCE_TIMEOUT.as_secs() / 60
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
pub(super) fn read_requirement_modules(path: &Path) -> Result<Vec<String>, String> {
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
pub(super) fn read_requirements_text(path: &Path) -> Result<String, String> {
    let text = fs::read_to_string(path)
        .map_err(|e| format!("Failed to read requirements file '{}': {}", path.display(), e))?;
    Ok(text.replace("\r\n", "\n").trim().to_string())
}

/// Reads the fingerprint recorded in a marker or override file. Legacy markers
/// (`ok`, or a bare path with no fingerprint line) never match, which is what
/// forces existing installs through setup after an update.
pub(super) fn marker_fingerprint(path: &Path) -> Option<String> {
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
pub(super) fn verify_modules_importable(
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

    let output = run_command_with_timeout(&mut check_cmd, IMPORT_CHECK_TIMEOUT)
        .ok_or_else(|| {
            format!(
                "Timed out after {}s verifying Python imports ({}).",
                IMPORT_CHECK_TIMEOUT.as_secs(),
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

/// Imports every required package once, off the async runtime.
pub(super) async fn venv_packages_work(app_handle: &AppHandle, python_exe: &Path) -> bool {
    let app = app_handle.clone();
    let python = python_exe.to_path_buf();
    tauri::async_runtime::spawn_blocking(move || {
        let modules = resolve_word_timing_requirements(&app).and_then(|path| read_requirement_modules(&path));
        modules.is_ok_and(|modules| verify_modules_importable(&app, &python, &modules).is_ok())
    })
    .await
    .unwrap_or(false)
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
