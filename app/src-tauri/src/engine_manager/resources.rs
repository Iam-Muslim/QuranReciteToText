//! Where the aligner script, its requirements, the models and the ready Python are.

use super::*;

// ── Aligner script resolution ────────────────────────────────────────────────

/// File name of the local aligner script shipped with the app.
const ALIGNER_SCRIPT_NAME: &str = "local_word_timing_segmenter.py";
/// Location of the aligner script inside the Tauri resource directory.
const ALIGNER_SCRIPT_RESOURCE: &str = "python/local_word_timing_segmenter.py";
/// pip requirements for the aligner runtime, shipped next to the script.
pub(super) const WORD_TIMING_REQUIREMENTS_NAME: &str = "word_timing_requirements.txt";
const WORD_TIMING_REQUIREMENTS_RESOURCE: &str = "python/word_timing_requirements.txt";

/// Resolves the absolute path to the aligner script.
///
/// Order: bundled Tauri resource (production builds) → source-tree checkout
/// next to this crate (development). No other fallbacks are assumed.
pub(super) fn resolve_aligner_script(app_handle: &AppHandle) -> Result<PathBuf, String> {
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
pub(super) fn resolve_word_timing_requirements(app_handle: &AppHandle) -> Result<PathBuf, String> {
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

// ── Project root & model directory resolution ─────────────────────────────────

/// Strips Windows extended-length path prefixes (`\\?\` / `\\?\UNC\`) so paths
/// shown to users or passed to Python/pip work cleanly in standard shells.
pub(super) fn clean_windows_path(path: PathBuf) -> PathBuf {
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

pub(super) fn onnx_dir_has_valid_models(dir: &Path) -> bool {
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

pub(super) fn get_app_data_models_dir(app_handle: &AppHandle) -> Result<PathBuf, String> {
    let app_data = app_handle
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?;
    Ok(app_data.join("models"))
}

/// Returns a directory override for `QRT_MODEL_DIR` when models live in `app_data/models`
/// rather than the bundled `project_root/data/onnx`.
pub(super) fn resolve_model_dir_override(app_handle: &AppHandle, project_root: &Path) -> Option<PathBuf> {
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

pub(super) fn clear_system_python_override(app_handle: &AppHandle) {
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
pub(super) fn fingerprint_requirements(text: &str) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in text.as_bytes() {
        hash ^= *byte as u64;
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("fnv1a64:{:016x}", hash)
}

/// Fingerprint of the requirements file bundled with the running app.
pub(super) fn requirements_fingerprint(app_handle: &AppHandle) -> Option<String> {
    let req_path = resolve_word_timing_requirements(app_handle).ok()?;
    let text = read_requirements_text(&req_path).ok()?;
    Some(fingerprint_requirements(&text))
}

pub(super) fn resolve_ready_python_exe(app_handle: &AppHandle) -> Option<PathBuf> {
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

pub(super) fn try_system_python_with_existing_deps(app_handle: &AppHandle) -> Option<PathBuf> {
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
