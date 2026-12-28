mod process_utils;
mod engine_manager;
mod waveform;
mod audio_proxy;

use std::collections::HashSet;
use std::fs;
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::{AppHandle, Manager};
use serde::{Deserialize, Serialize};

// ── Basic helpers ─────────────────────────────────────────────────────────────

#[tauri::command]
fn get_app_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

#[tauri::command]
fn get_engine_status() -> engine_manager::EngineStatus {
    engine_manager::get_engine_status()
}

#[tauri::command]
fn is_engine_installed(app_handle: AppHandle) -> bool {
    engine_manager::is_environment_fully_installed(&app_handle)
}

#[tauri::command]
async fn ensure_engine(app_handle: AppHandle) -> Result<engine_manager::EngineStatus, String> {
    // Repair/verification flow: always run the full engine audit.
    engine_manager::start_engine(app_handle.clone(), true).await?;
    Ok(engine_manager::get_engine_status())
}

// ── Alignment — direct process execution ──────────────────────────────────────

#[derive(Debug, Deserialize)]
struct AlignRequest {
    audio_path: Option<String>,
    fast: Option<bool>,
    qiraat: Option<String>,
    letter_timing: Option<bool>,
}

/// Starts alignment by spawning the Python segmenter directly.
/// Progress is streamed via the `align-event` Tauri event, NOT HTTP.
/// Runs on a blocking worker thread so the UI never freezes while the
/// engine is being stopped/started.
#[tauri::command]
async fn run_align(app_handle: AppHandle, request: AlignRequest) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        engine_manager::run_alignment(
            app_handle,
            request.audio_path,
            request.fast.unwrap_or(false),
            request.qiraat,
            request.letter_timing,
        )
    })
    .await
    .map_err(|e| format!("Alignment task failed: {}", e))?
}

/// Pre-warms the persistent Python alignment worker in the background.
#[tauri::command]
async fn warm_align(app_handle: AppHandle, fast: Option<bool>) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        engine_manager::warm_align_engine(app_handle, fast.unwrap_or(true))
    })
    .await
    .map_err(|e| format!("Warm align task failed: {}", e))?
}

/// Stops the active alignment process.
#[tauri::command]
fn stop_align() {
    engine_manager::stop_engine();
}

/// Freezes the active alignment job in place (any pipeline stage).
/// Returns true when the worker process was actually suspended; false when the
/// job is between files, in which case the frontend holds the queue.
#[tauri::command]
fn pause_align() -> Result<bool, String> {
    engine_manager::pause_engine()
}

/// Resumes a paused alignment job without restarting it.
#[tauri::command]
fn resume_align() -> Result<bool, String> {
    engine_manager::resume_engine()
}

// ── Project management (direct disk, no HTTP) ─────────────────────────────────

fn get_projects_dir(app_handle: &AppHandle) -> Result<PathBuf, String> {
    let data_dir = app_handle
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?;
    Ok(data_dir.join("projects"))
}

/// Held only while one project file is being read or written, so a listing on a
/// background thread never blocks a save from replacing that file.
static PROJECT_FILE_LOCK: Mutex<()> = Mutex::new(());

fn read_project_file(path: &Path) -> std::io::Result<String> {
    let _guard = PROJECT_FILE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    fs::read_to_string(path)
}

/// Writes a project atomically (to `.part`, then rename) straight from memory to
/// disk. Compact JSON: indentation made large projects several times bigger.
/// The bytes are forced to the disk before the rename; otherwise a power cut
/// could leave the new name on an empty file, with the old version gone.
fn write_project_file(dest: &Path, data: &serde_json::Value) -> Result<(), String> {
    let temp = dest.with_extension("part");
    let _guard = PROJECT_FILE_LOCK.lock().unwrap_or_else(|e| e.into_inner());

    let write_temp = || -> std::io::Result<()> {
        let mut writer = BufWriter::new(fs::File::create(&temp)?);
        serde_json::to_writer(&mut writer, data)?;
        writer.flush()?;
        writer.get_ref().sync_all()
    };
    if let Err(e) = write_temp() {
        let _ = fs::remove_file(&temp);
        return Err(format!("Failed to write project: {}", e));
    }
    fs::rename(&temp, dest).map_err(|e| {
        let _ = fs::remove_file(&temp);
        format!("Failed to save project: {}", e)
    })
}

/// Number of items in a JSON array, without keeping the items.
#[derive(Default)]
struct ArrayLength(usize);

impl<'de> Deserialize<'de> for ArrayLength {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct LengthVisitor;

        impl<'de> serde::de::Visitor<'de> for LengthVisitor {
            type Value = ArrayLength;

            fn expecting(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result {
                formatter.write_str("an array")
            }

            fn visit_seq<A: serde::de::SeqAccess<'de>>(self, mut seq: A) -> Result<ArrayLength, A::Error> {
                let mut length = 0;
                while seq.next_element::<serde::de::IgnoredAny>()?.is_some() {
                    length += 1;
                }
                Ok(ArrayLength(length))
            }
        }

        deserializer.deserialize_seq(LengthVisitor)
    }
}

/// The few surah fields a project card shows. Words, letters and waveform peaks
/// are skipped while parsing, so they never reach memory or the interface.
#[derive(Deserialize, Serialize)]
struct SurahOverview {
    #[serde(default)]
    surah_number: serde_json::Value,
    #[serde(default)]
    surah_name_arabic: serde_json::Value,
    #[serde(default)]
    surah_name_english: serde_json::Value,
    #[serde(default)]
    status: serde_json::Value,
    #[serde(default)]
    audio_duration_seconds: serde_json::Value,
    #[serde(default, skip_serializing)]
    ayahs: ArrayLength,
}

#[derive(Deserialize)]
struct ProjectOverview {
    #[serde(default)]
    surahs: Vec<SurahOverview>,
    #[serde(flatten)]
    fields: serde_json::Map<String, serde_json::Value>,
}

/// Parses a project file for the project list. A file with an unusual shape is
/// read in full, so it is listed exactly as before.
fn parse_project_overview(content: &str) -> Option<serde_json::Value> {
    let Ok(overview) = serde_json::from_str::<ProjectOverview>(content) else {
        return serde_json::from_str(content).ok();
    };
    let total_ayahs: usize = overview.surahs.iter().map(|surah| surah.ayahs.0).sum();
    let mut fields = overview.fields;
    let has_total = fields.get("total_ayahs").and_then(|v| v.as_f64()).is_some_and(|n| n > 0.0);
    if !has_total {
        fields.insert("total_ayahs".to_string(), serde_json::json!(total_ayahs));
    }
    fields.insert("surahs".to_string(), serde_json::to_value(overview.surahs).ok()?);
    Some(serde_json::Value::Object(fields))
}

/// Name shown for a project saved without one: its first surah, else its file.
fn derived_project_name(project: &serde_json::Map<String, serde_json::Value>, file_name: &str) -> String {
    let first_surah = project.get("surahs").and_then(|s| s.get(0));
    ["surah_name_arabic", "surah_name_english"]
        .iter()
        .filter_map(|key| first_surah?.get(key)?.as_str())
        .find(|name| !name.trim().is_empty())
        .unwrap_or_else(|| file_name.trim_end_matches(".qproj"))
        .to_string()
}

/// Lists all .qproj files in the app data projects directory.
/// Runs off the main thread so many large projects never freeze the window.
#[tauri::command]
async fn list_projects(app_handle: AppHandle) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || list_projects_impl(&app_handle))
        .await
        .map_err(|e| format!("Project list task failed: {}", e))?
}

fn list_projects_impl(app_handle: &AppHandle) -> Result<serde_json::Value, String> {
    let projects_dir = get_projects_dir(app_handle)?;
    fs::create_dir_all(&projects_dir).map_err(|e| e.to_string())?;

    let mut projects_with_time: Vec<(std::time::SystemTime, serde_json::Value)> = Vec::new();

    for entry in fs::read_dir(&projects_dir).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        if path.extension().map(|e| e == "qproj").unwrap_or(false) {
            if let Ok(content) = read_project_file(&path) {
                if let Some(mut data) = parse_project_overview(&content) {
                    let fname = path.file_name().unwrap_or_default().to_string_lossy().to_string();
                    let mtime = fs::metadata(&path).and_then(|m| m.modified()).unwrap_or(std::time::SystemTime::UNIX_EPOCH);
                    if let Some(obj) = data.as_object_mut() {
                        obj.insert("file_name".to_string(), serde_json::json!(fname.clone()));
                        let pname = obj.get("project_name").and_then(|v| v.as_str()).unwrap_or("");
                        if pname == "." || pname.is_empty() {
                            let derived = derived_project_name(obj, &fname);
                            obj.insert("project_name".to_string(), serde_json::json!(derived));
                        }
                    }
                    projects_with_time.push((mtime, data));
                }
            }
        }
    }

    // Sort by modified time descending (most recent first)
    projects_with_time.sort_by(|a, b| b.0.cmp(&a.0));
    let projects: Vec<serde_json::Value> = projects_with_time.into_iter().map(|(_, p)| p).collect();

    Ok(serde_json::json!({ "projects": projects }))
}

/// Loads a project by filename, off the main thread.
#[tauri::command]
async fn load_project(app_handle: AppHandle, file: String) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || load_project_impl(&app_handle, file))
        .await
        .map_err(|e| format!("Project load task failed: {}", e))?
}

fn load_project_impl(app_handle: &AppHandle, file: String) -> Result<serde_json::Value, String> {
    let projects_dir = get_projects_dir(app_handle)?;
    let safe_name = sanitize_filename(&file);
    let mut path = projects_dir.join(&safe_name);
    if !path.exists() {
        let direct_path = projects_dir.join(&file);
        if direct_path.exists() {
            path = direct_path;
        } else {
            let with_ext = projects_dir.join(format!("{}.qproj", file.trim_end_matches(".qproj")));
            if with_ext.exists() {
                path = with_ext;
            } else {
                return Err(format!("Project file not found: {}", file));
            }
        }
    }
    let content = read_project_file(&path).map_err(|e| e.to_string())?;
    let mut data: serde_json::Value = serde_json::from_str(&content).map_err(|e| e.to_string())?;
    drop(content);
    let fname = path.file_name().unwrap_or_default().to_string_lossy().to_string();
    if let Some(obj) = data.as_object_mut() {
        obj.insert("file_name".to_string(), serde_json::json!(fname));
    }
    Ok(data)
}

#[derive(Debug, Deserialize)]
struct SaveProjectRequest {
    file: String,
    data: serde_json::Value,
}

/// Saves a project atomically (write to .part, then rename).
/// `(async)` here and below: file work runs off the main thread, so a large
/// project or a slow disk never freezes the window.
#[tauri::command(async)]
fn save_project(app_handle: AppHandle, request: SaveProjectRequest) -> Result<(), String> {
    let projects_dir = get_projects_dir(&app_handle)?;
    fs::create_dir_all(&projects_dir).map_err(|e| e.to_string())?;

    let safe_name = sanitize_filename(&request.file);
    let dest = projects_dir.join(&safe_name);

    let mut data = request.data;
    if let Some(obj) = data.as_object_mut() {
        obj.insert("file_name".to_string(), serde_json::json!(safe_name));
    }

    write_project_file(&dest, &data)
}

#[derive(Debug, Deserialize)]
struct CreateProjectRequest {
    name: String,
    data: serde_json::Value,
}

/// Creates a new project file.
#[tauri::command(async)]
fn create_project(app_handle: AppHandle, request: CreateProjectRequest) -> Result<serde_json::Value, String> {
    let projects_dir = get_projects_dir(&app_handle)?;
    fs::create_dir_all(&projects_dir).map_err(|e| e.to_string())?;

    let safe_name = sanitize_filename(&request.name);
    let dest = unique_path(&projects_dir, &safe_name);

    let fname = dest.file_name().unwrap_or_default().to_string_lossy().to_string();
    let clean_project_name = if request.name.trim() == "." || request.name.trim().is_empty() {
        fname.trim_end_matches(".qproj").to_string()
    } else {
        request.name.trim().to_string()
    };

    let mut data = request.data;
    if let Some(obj) = data.as_object_mut() {
        obj.insert("file_name".to_string(), serde_json::json!(fname.clone()));
        obj.insert("project_name".to_string(), serde_json::json!(clean_project_name));
    }

    write_project_file(&dest, &data)?;

    Ok(serde_json::json!({ "file": fname.clone(), "file_name": fname, "path": dest.to_string_lossy() }))
}

#[derive(Debug, Deserialize)]
struct DeleteProjectRequest {
    file: String,
}

/// Deletes a project file.
#[tauri::command(async)]
fn delete_project(app_handle: AppHandle, request: DeleteProjectRequest) -> Result<(), String> {
    // An empty name would turn into the default one and delete a real project.
    if request.file.trim().is_empty() {
        return Err("No project file was given.".to_string());
    }
    let projects_dir = get_projects_dir(&app_handle)?;
    let safe_name = sanitize_filename(&request.file);
    let path = projects_dir.join(&safe_name);
    if path.exists() {
        fs::remove_file(&path).map_err(|e| e.to_string())?;
    } else {
        let direct_path = projects_dir.join(&request.file);
        if direct_path.exists() {
            fs::remove_file(&direct_path).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

#[derive(Debug, Deserialize)]
struct DuplicateProjectRequest {
    file: String,
}

/// Duplicates a project file.
#[tauri::command(async)]
fn duplicate_project(app_handle: AppHandle, request: DuplicateProjectRequest) -> Result<serde_json::Value, String> {
    let projects_dir = get_projects_dir(&app_handle)?;
    let mut src = projects_dir.join(sanitize_filename(&request.file));
    if !src.exists() {
        src = projects_dir.join(&request.file);
    }
    if !src.exists() {
        return Err(format!("Project not found: {}", request.file));
    }

    let stem = src.file_stem().unwrap_or_default().to_string_lossy().to_string();
    let copy_name = format!("{} Copy.qproj", stem);
    let dest = unique_path(&projects_dir, &copy_name);
    let dest_fname = dest.file_name().unwrap_or_default().to_string_lossy().to_string();
    let dest_stem = dest_fname.trim_end_matches(".qproj").to_string();

    if let Ok(content) = read_project_file(&src) {
        if let Ok(mut data) = serde_json::from_str::<serde_json::Value>(&content) {
            if let Some(obj) = data.as_object_mut() {
                obj.insert("file_name".to_string(), serde_json::json!(dest_fname.clone()));
                obj.insert("project_name".to_string(), serde_json::json!(dest_stem));
            }
            write_project_file(&dest, &data)?;
            return Ok(serde_json::json!({ "file": dest_fname }));
        }
    }

    fs::copy(&src, &dest).map_err(|e| e.to_string())?;
    let fname = dest.file_name().unwrap_or_default().to_string_lossy().to_string();
    Ok(serde_json::json!({ "file": fname }))
}

// ── Audio / media ─────────────────────────────────────────────────────────────

#[derive(Debug, Deserialize)]
struct ScanDirRequest {
    dir_path: String,
}

/// Scans a directory for audio files, off the main thread: a folder on a slow or
/// network drive can take a while.
#[tauri::command]
async fn scan_audio_dir(request: ScanDirRequest) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || scan_audio_dir_impl(request))
        .await
        .map_err(|e| format!("Folder scan task failed: {}", e))?
}

/// A folder link that leads back to a folder already being scanned (or already
/// scanned through another link) would make the scan run forever.
fn is_repeated_folder_link(link: &Path, parent: &Path, visited_links: &mut HashSet<PathBuf>) -> bool {
    let is_link = fs::symlink_metadata(link).is_ok_and(|m| m.file_type().is_symlink());
    if !is_link {
        return false;
    }
    let Ok(target) = fs::canonicalize(link) else { return true };
    let inside_target = fs::canonicalize(parent).is_ok_and(|here| here.starts_with(&target));
    inside_target || !visited_links.insert(target)
}

fn scan_audio_dir_impl(request: ScanDirRequest) -> Result<serde_json::Value, String> {
    let p = PathBuf::from(&request.dir_path);
    if !p.is_dir() {
        return Err(format!("Directory not found: {}", request.dir_path));
    }

    let audio_extensions = [".mp3", ".wav", ".m4a", ".ogg", ".flac", ".aac", ".opus"];
    let mut files: Vec<serde_json::Value> = Vec::new();

    fn walk(
        dir: &Path,
        extensions: &[&str],
        base: &Path,
        files: &mut Vec<serde_json::Value>,
        visited_links: &mut HashSet<PathBuf>,
    ) {
        let Ok(entries) = fs::read_dir(dir) else { return };
        let mut sorted: Vec<_> = entries.flatten().collect();
        sorted.sort_by_key(|entry| entry.file_name());

        for entry in sorted {
            let path = entry.path();
            if path.is_dir() {
                if !is_repeated_folder_link(&path, dir, visited_links) {
                    walk(&path, extensions, base, files, visited_links);
                }
                continue;
            }
            if !path.is_file() {
                continue;
            }

            let Some(extension) = path.extension() else { continue };
            let extension = format!(".{}", extension.to_string_lossy().to_lowercase());
            if !extensions.contains(&extension.as_str()) {
                continue;
            }

            let Some(name) = path.file_name() else { continue };
            let Ok(relative) = path.strip_prefix(base) else { continue };
            let Ok(metadata) = fs::metadata(&path) else { continue };

            files.push(serde_json::json!({
                "name": name.to_string_lossy(),
                "rel_path": relative.to_string_lossy().replace('\\', "/"),
                "path": path.to_string_lossy().replace('\\', "/"),
                "size": metadata.len(),
            }));
        }
    }

    walk(&p, &audio_extensions, &p, &mut files, &mut HashSet::new());

    Ok(serde_json::json!({
        "directory": p.to_string_lossy().replace('\\', "/"),
        "total_files": files.len(),
        "audio_files": files,
    }))
}

// ── System ────────────────────────────────────────────────────────────────────

#[derive(Debug, Deserialize)]
struct RevealRequest {
    path: String,
}

/// Opens a path in the OS file explorer.
#[tauri::command]
fn reveal_in_explorer(app_handle: AppHandle, request: RevealRequest) -> Result<(), String> {
    let mut path = PathBuf::from(&request.path);
    if !path.exists() {
        if let Ok(projects_dir) = get_projects_dir(&app_handle) {
            if request.path == "projects" || request.path.is_empty() {
                path = projects_dir;
            } else {
                let candidate = projects_dir.join(&request.path);
                if candidate.exists() {
                    path = candidate;
                } else {
                    let with_ext = projects_dir.join(format!("{}.qproj", request.path.trim_end_matches(".qproj")));
                    if with_ext.exists() {
                        path = with_ext;
                    }
                }
            }
        }
    }

    #[cfg(target_os = "windows")]
    {
        use std::process::Command;
        // Explorer ignores paths written with forward slashes and opens Documents.
        let native_path = path.to_string_lossy().replace('/', "\\");
        if path.is_file() {
            let _ = Command::new("explorer")
                .args(["/select,", &native_path])
                .spawn();
        } else {
            let _ = Command::new("explorer").arg(&native_path).spawn();
        }
    }
    #[cfg(target_os = "macos")]
    {
        use std::process::Command;
        let _ = Command::new("open").arg("-R").arg(&path).spawn();
    }
    #[cfg(target_os = "linux")]
    {
        use std::process::Command;
        let target = if path.is_file() {
            path.parent().unwrap_or(&path)
        } else {
            &path
        };
        let _ = Command::new("xdg-open").arg(target).spawn();
    }
    Ok(())
}

#[derive(Debug, Deserialize)]
struct ReadTextFileRequest {
    path: String,
}

/// Reads a user-selected UTF-8 text file (timings JSON) from an explicit path.
#[tauri::command(async)]
fn read_text_file(request: ReadTextFileRequest) -> Result<String, String> {
    let path = PathBuf::from(&request.path);
    if !path.is_file() {
        return Err(format!("File not found: {}", request.path));
    }
    let text = fs::read_to_string(&path).map_err(|e| format!("Failed to read file: {}", e))?;
    // Windows editors may start a file with an invisible mark that is not JSON.
    Ok(text.strip_prefix('\u{feff}').map(str::to_string).unwrap_or(text))
}

#[derive(Debug, Deserialize)]
struct SaveFilePathRequest {
    path: String,
    content: String,
}

/// Writes arbitrary text content directly to a user-chosen destination file path.
#[tauri::command(async)]
fn save_file_to_path(request: SaveFilePathRequest) -> Result<(), String> {
    let p = PathBuf::from(&request.path);
    if let Some(parent) = p.parent() {
        let _ = fs::create_dir_all(parent);
    }
    fs::write(&p, request.content).map_err(|e| format!("Failed to write file to path: {}", e))
}

/// Returns byte lengths for local file paths in a single IPC call without reading file contents.
#[tauri::command(async)]
fn get_file_sizes(paths: Vec<String>) -> Vec<Option<u64>> {
    paths
        .into_iter()
        .map(|raw| {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return None;
            }
            fs::metadata(trimmed)
                .ok()
                .filter(|m| m.is_file())
                .map(|m| m.len())
        })
        .collect()
}

// ── Utilities ─────────────────────────────────────────────────────────────────

fn sanitize_filename(name: &str) -> String {
    let raw = name.trim();
    let stem = if raw.to_lowercase().ends_with(".qproj") {
        &raw[..raw.len() - 6]
    } else {
        raw
    };

    let safe_stem: String = stem
        .chars()
        .map(|c| {
            if matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' | '\0') {
                '_'
            } else {
                c
            }
        })
        .collect();

    let trimmed = safe_stem.trim().trim_matches('.').trim().to_string();
    let final_stem = if trimmed.is_empty() {
        "Recitation Project".to_string()
    } else {
        trimmed
    };

    format!("{}.qproj", final_stem)
}

fn unique_path(dir: &Path, name: &str) -> PathBuf {
    let path = dir.join(name);
    if !path.exists() {
        return path;
    }
    let stem = Path::new(name)
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "Recitation Project".to_string());
    let ext = ".qproj";
    for i in 2..100 {
        let candidate = dir.join(format!("{} ({}){}", stem, i, ext));
        if !candidate.exists() {
            return candidate;
        }
    }
    dir.join(format!("{}_{}{}", stem, std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0), ext))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!("qrt_{name}_{nanos}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn project_overview_keeps_card_fields_and_drops_words() {
        let content = r#"{
            "project_name": "مشروع", "status": "verified",
            "settings": {"riwayah": "Warsh", "cloud_origin": true},
            "surahs": [
                {"surah_number": 1, "surah_name_arabic": "الفاتحة", "status": "aligned",
                 "audio_duration_seconds": 42.5, "peaks": [0.1, 0.2],
                 "ayahs": [{"ayah": 1, "segments": []}, {"ayah": 2, "segments": []}]},
                {"surah_number": 112, "ayahs": []}
            ]
        }"#;
        let overview = parse_project_overview(content).unwrap();

        assert_eq!(overview["project_name"], "مشروع");
        assert_eq!(overview["settings"]["riwayah"], "Warsh");
        assert_eq!(overview["total_ayahs"], 2);
        assert_eq!(overview["surahs"].as_array().unwrap().len(), 2);
        assert_eq!(overview["surahs"][0]["surah_number"], 1);
        assert_eq!(overview["surahs"][0]["audio_duration_seconds"], 42.5);
        assert!(overview["surahs"][0].get("peaks").is_none());
        assert!(overview["surahs"][0].get("ayahs").is_none());
    }

    #[test]
    fn project_overview_still_lists_unusual_files() {
        let unusual = parse_project_overview(r#"{"project_name": "x", "surahs": null}"#).unwrap();
        assert_eq!(unusual["project_name"], "x");
        assert!(parse_project_overview("{ broken").is_none());
    }

    #[test]
    fn project_file_round_trips_and_leaves_no_temp_file() {
        let dir = temp_dir("project");
        let dest = dir.join("تلاوة v1.0.qproj");
        let first = serde_json::json!({"project_name": "a", "surahs": [1, 2, 3]});
        let second = serde_json::json!({"project_name": "b", "surahs": []});
        write_project_file(&dest, &first).unwrap();
        write_project_file(&dest, &second).unwrap();

        let saved: serde_json::Value = serde_json::from_str(&read_project_file(&dest).unwrap()).unwrap();
        assert_eq!(saved, second);
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn unnamed_project_is_listed_by_its_surah_or_file() {
        let name = |content: &str| {
            let overview = parse_project_overview(content).unwrap();
            derived_project_name(overview.as_object().unwrap(), "ملف.qproj")
        };
        assert_eq!(name(r#"{"surahs": [{"surah_name_arabic": "الملك", "surah_name_english": "Al-Mulk"}]}"#), "الملك");
        assert_eq!(name(r#"{"surahs": [{"surah_name_english": "Al-Mulk"}]}"#), "Al-Mulk");
        assert_eq!(name(r#"{"surahs": []}"#), "ملف");
    }

    #[test]
    fn text_file_is_read_without_its_byte_order_mark() {
        let dir = temp_dir("bom");
        let path = dir.join("timings.json");
        fs::write(&path, "\u{feff}{\"surahs\": []}").unwrap();
        let text = read_text_file(ReadTextFileRequest { path: path.to_string_lossy().to_string() }).unwrap();
        assert_eq!(text, "{\"surahs\": []}");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn folder_scan_finds_nested_audio_in_order() {
        let dir = temp_dir("scan");
        fs::create_dir_all(dir.join("b")).unwrap();
        fs::write(dir.join("b").join("002.MP3"), b"x").unwrap();
        fs::write(dir.join("a.wav"), b"xy").unwrap();
        fs::write(dir.join("notes.txt"), b"x").unwrap();

        let result = scan_audio_dir_impl(ScanDirRequest {
            dir_path: dir.to_string_lossy().to_string(),
        })
        .unwrap();
        let names: Vec<_> = result["audio_files"]
            .as_array()
            .unwrap()
            .iter()
            .map(|f| f["rel_path"].as_str().unwrap().to_string())
            .collect();
        assert_eq!(names, ["a.wav", "b/002.MP3"]);
        let _ = fs::remove_dir_all(&dir);
    }
}

// ── App entry point ───────────────────────────────────────────────────────────

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            #[cfg(desktop)]
            app.handle().plugin(tauri_plugin_updater::Builder::new().build())?;

            let cache_dir = app
                .path()
                .app_data_dir()
                .map(|d| d.join("audio_cache"))
                .map_err(|e| format!("Failed to resolve app data dir: {}", e))?;
            let proxy_state = audio_proxy::AudioProxyState::start(cache_dir)
                .map_err(|e| format!("Failed to start local audio proxy: {}", e))?;
            app.manage(proxy_state);

            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                if let Err(err) = engine_manager::start_engine(handle, false).await {
                    eprintln!("[QuranReciteToText] Engine initialization error: {}", err);
                }
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            // Core
            get_app_version,
            get_engine_status,
            is_engine_installed,
            ensure_engine,
            // Alignment
            run_align,
            warm_align,
            stop_align,
            pause_align,
            resume_align,
            // Projects
            list_projects,
            load_project,
            save_project,
            create_project,
            delete_project,
            duplicate_project,
            // Audio
            scan_audio_dir,
            audio_proxy::resolve_remote_audio_proxy_url,
            waveform::get_audio_waveform,
            waveform::get_duration,
            waveform::audio_timestamp_stretch_ms,
            waveform::normalize_audio_timestamps,
            waveform::split_audio_segments,
            // System
            reveal_in_explorer,
            read_text_file,
            save_file_to_path,
            get_file_sizes,
        ])
        .build(tauri::generate_context!())
        .expect("error while building Quran Recite2Text application")
        .run(|_app_handle, event| {
            if matches!(
                event,
                tauri::RunEvent::ExitRequested { .. } | tauri::RunEvent::Exit
            ) {
                engine_manager::stop_engine();
            }
        });
}
