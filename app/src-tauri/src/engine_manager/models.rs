//! Downloads the alignment models that are missing.

use super::*;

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
    let zipformer_url = "https://github.com/Recite-Quran/Natlu/releases/download/models-latest/zipformer_p_arabic_v3.int8.onnx";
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
