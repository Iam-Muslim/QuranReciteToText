use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Emitter, Manager};
use crate::process_utils::configure_command_no_window;

fn verify_media_binary(candidate: &str) -> bool {
    let mut cmd = Command::new(candidate);
    cmd.arg("-version");
    configure_command_no_window(&mut cmd);
    matches!(cmd.output(), Ok(output) if output.status.success())
}

fn collect_media_tool_candidates(
    resource_dir: Option<&Path>,
    exe_dir: Option<&Path>,
    tool_name: &str,
    exe_name: &str,
    fallback_paths: &[&str],
) -> Vec<String> {
    let mut candidates = Vec::new();
    let mut push_unique = |value: String| {
        if !value.is_empty() && !candidates.contains(&value) {
            candidates.push(value);
        }
    };

    // Prefer binaries bundled alongside the app so Linux/Windows installs work
    // even when FFmpeg is not installed globally on PATH.
    if let Some(res_dir) = resource_dir {
        for rel in [PathBuf::from("binaries").join(exe_name), PathBuf::from(exe_name)] {
            let candidate = res_dir.join(rel);
            if candidate.is_file() {
                push_unique(candidate.to_string_lossy().to_string());
            }
        }
    }

    if let Some(dir) = exe_dir {
        for rel in [
            PathBuf::from("binaries").join(exe_name),
            PathBuf::from("resources").join("binaries").join(exe_name),
            PathBuf::from(exe_name),
        ] {
            let candidate = dir.join(rel);
            if candidate.is_file() {
                push_unique(candidate.to_string_lossy().to_string());
            }
        }
    }

    for candidate in fallback_paths {
        if Path::new(candidate).is_file() {
            push_unique((*candidate).to_string());
        }
    }

    push_unique(tool_name.to_string());
    candidates
}

/// Working tool paths found earlier in this session. Checking a candidate starts
/// a process, so doing it once instead of before every probe saves CPU and disk.
/// Only successes are kept: a tool installed later is still found.
static RESOLVED_MEDIA_TOOLS: Mutex<Option<HashMap<String, String>>> = Mutex::new(None);

fn cached_media_tool(tool_name: &str) -> Option<String> {
    let guard = RESOLVED_MEDIA_TOOLS.lock().unwrap_or_else(|e| e.into_inner());
    let path = guard.as_ref()?.get(tool_name)?.clone();
    // A bare name is looked up on PATH by the OS; a real path must still exist.
    (path == tool_name || Path::new(&path).is_file()).then_some(path)
}

fn resolve_media_tool(
    app_handle: Option<&AppHandle>,
    tool_name: &str,
    exe_name: &str,
    fallback_paths: &[&str],
) -> Option<String> {
    if let Some(path) = cached_media_tool(tool_name) {
        return Some(path);
    }

    let resource_dir = app_handle.and_then(|handle| handle.path().resource_dir().ok());
    let exe_path = std::env::current_exe().ok();
    let exe_dir = exe_path.as_deref().and_then(|p| p.parent());

    let candidates = collect_media_tool_candidates(
        resource_dir.as_deref(),
        exe_dir,
        tool_name,
        exe_name,
        fallback_paths,
    );

    let found = candidates.into_iter().find(|c| verify_media_binary(c))?;
    RESOLVED_MEDIA_TOOLS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get_or_insert_with(HashMap::new)
        .insert(tool_name.to_string(), found.clone());
    Some(found)
}

/// Appends a line and keeps only the last `max_len` bytes. The cut moves forward
/// to a character boundary: file names in FFmpeg messages are often Arabic, and
/// cutting inside a character would panic.
fn push_log_tail(buf: &mut String, line: &str, max_len: usize) {
    buf.push_str(line);
    buf.push('\n');
    if buf.len() > max_len {
        let mut cut = buf.len() - max_len;
        while !buf.is_char_boundary(cut) {
            cut += 1;
        }
        buf.drain(0..cut);
    }
}

/// Resolves ffmpeg executable path from bundled resources, known locations, or PATH.
pub fn resolve_ffmpeg(app_handle: Option<&AppHandle>) -> Option<String> {
    #[cfg(target_os = "windows")]
    let (exe_name, fallbacks): (&str, &[&str]) = (
        "ffmpeg.exe",
        &[
            "C:\\ffmpeg\\ffmpeg.exe",
            "binaries/ffmpeg.exe",
            "resources/binaries/ffmpeg.exe",
        ],
    );
    #[cfg(not(target_os = "windows"))]
    let (exe_name, fallbacks): (&str, &[&str]) = (
        "ffmpeg",
        &[
            "binaries/ffmpeg",
            "resources/binaries/ffmpeg",
            "/usr/local/bin/ffmpeg",
            "/usr/bin/ffmpeg",
            "/opt/homebrew/bin/ffmpeg",
        ],
    );
    resolve_media_tool(app_handle, "ffmpeg", exe_name, fallbacks)
}

/// Resolves ffprobe executable path from bundled resources, known locations, or PATH.
pub fn resolve_ffprobe(app_handle: Option<&AppHandle>) -> Option<String> {
    #[cfg(target_os = "windows")]
    let (exe_name, fallbacks): (&str, &[&str]) = (
        "ffprobe.exe",
        &[
            "C:\\ffmpeg\\ffprobe.exe",
            "binaries/ffprobe.exe",
            "resources/binaries/ffprobe.exe",
        ],
    );
    #[cfg(not(target_os = "windows"))]
    let (exe_name, fallbacks): (&str, &[&str]) = (
        "ffprobe",
        &[
            "binaries/ffprobe",
            "resources/binaries/ffprobe",
            "/usr/local/bin/ffprobe",
            "/usr/bin/ffprobe",
            "/opt/homebrew/bin/ffprobe",
        ],
    );
    resolve_media_tool(app_handle, "ffprobe", exe_name, fallbacks)
}

/// Measures container PTS stretch vs decoded packet content duration (ms).
/// Essential for eliminating timing drift on long MP3/M4A Quran recitations.
/// Runs off the main thread so the UI stays responsive while ffprobe scans.
#[tauri::command]
pub async fn audio_timestamp_stretch_ms(
    app_handle: AppHandle,
    file_path: String,
) -> Result<i64, String> {
    tauri::async_runtime::spawn_blocking(move || audio_timestamp_stretch_ms_impl(&app_handle, file_path))
        .await
        .map_err(|e| format!("Timestamp stretch task failed: {}", e))?
}

fn parse_ffprobe_kv(stdout: &str) -> (String, String, f64, f64, f64) {
    let mut codec_name = String::new();
    let mut profile = String::new();
    let mut sample_rate: f64 = 0.0;
    let mut packets: f64 = 0.0;
    let mut audio_duration_s: f64 = 0.0;
    for line in stdout.lines() {
        if let Some(v) = line.strip_prefix("codec_name=") {
            codec_name = v.trim().to_string();
        } else if let Some(v) = line.strip_prefix("profile=") {
            profile = v.trim().to_string();
        } else if let Some(v) = line.strip_prefix("sample_rate=") {
            sample_rate = v.trim().parse().unwrap_or(0.0);
        } else if let Some(v) = line.strip_prefix("nb_frames=").or_else(|| line.strip_prefix("nb_read_packets=")) {
            let parsed = v.trim().parse::<f64>().unwrap_or(0.0);
            if parsed > 0.0 {
                packets = parsed;
            }
        } else if let Some(v) = line.strip_prefix("duration=") {
            audio_duration_s = v.trim().parse().unwrap_or(0.0);
        }
    }
    (codec_name, profile, sample_rate, packets, audio_duration_s)
}

fn run_ffprobe_stream_probe(
    ffprobe_path: &str,
    file_path: &str,
    count_packets: bool,
) -> Result<(String, String, f64, f64, f64), String> {
    let mut stream_cmd = Command::new(ffprobe_path);
    stream_cmd.args(["-v", "error", "-select_streams", "a:0"]);
    if count_packets {
        stream_cmd.arg("-count_packets");
    }
    stream_cmd.args([
        "-show_entries",
        if count_packets {
            "stream=codec_name,profile,sample_rate,nb_read_packets,duration"
        } else {
            "stream=codec_name,profile,sample_rate,nb_frames,duration"
        },
        "-of",
        "default=noprint_wrappers=1",
        file_path,
    ]);
    configure_command_no_window(&mut stream_cmd);
    let stream_out = stream_cmd
        .output()
        .map_err(|e| format!("Unable to execute ffprobe: {}", e))?;
    if !stream_out.status.success() {
        return Err(String::from_utf8_lossy(&stream_out.stderr).to_string());
    }
    Ok(parse_ffprobe_kv(&String::from_utf8_lossy(&stream_out.stdout)))
}

fn compute_stretch_ms(
    codec_name: &str,
    profile: &str,
    sample_rate: f64,
    packets: f64,
    audio_duration_s: f64,
) -> i64 {
    if sample_rate <= 0.0 || packets <= 0.0 || audio_duration_s <= 0.0 {
        return 0;
    }

    let is_he_aac = profile.contains("HE");
    let samples_per_frame: f64 = match codec_name {
        "aac" if is_he_aac => 2048.0,
        "aac" => 1024.0,
        "mp3" => 1152.0,
        "ac3" | "eac3" => 1536.0,
        "opus" => 960.0,
        _ => 1024.0,
    };

    let content_duration_s = packets * samples_per_frame / sample_rate;
    let stretch_s = audio_duration_s - content_duration_s;

    if stretch_s.abs() > audio_duration_s * 0.25 {
        return 0;
    }

    (stretch_s * 1000.0).round() as i64
}

fn audio_timestamp_stretch_ms_impl(app_handle: &AppHandle, file_path: String) -> Result<i64, String> {
    let path = Path::new(&file_path);
    if !path.exists() {
        return Err(format!("File not found: {}", file_path));
    }

    // Sample-accurate uncompressed/PCM/FLAC formats have no lossy packet-frame PTS stretch.
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_lowercase())
        .unwrap_or_default();
    if matches!(ext.as_str(), "wav" | "flac" | "aif" | "aiff" | "pcm") {
        return Ok(0);
    }

    let ffprobe_path = resolve_ffprobe(Some(app_handle))
        .ok_or_else(|| "ffprobe binary not found".to_string())?;

    // Fast path: read header nb_frames first (<25ms) without scanning every packet in the file.
    let (codec_name, profile, sample_rate, packets, audio_duration_s) =
        run_ffprobe_stream_probe(&ffprobe_path, &file_path, false)?;

    if packets > 0.0 {
        return Ok(compute_stretch_ms(
            &codec_name,
            &profile,
            sample_rate,
            packets,
            audio_duration_s,
        ));
    }

    // Only packetized lossy codecs without header nb_frames (e.g. raw ADTS/CBR MP3) need -count_packets.
    if !matches!(codec_name.as_str(), "aac" | "mp3" | "ac3" | "eac3" | "opus") {
        return Ok(0);
    }

    let (codec_name, profile, sample_rate, packets, audio_duration_s) =
        run_ffprobe_stream_probe(&ffprobe_path, &file_path, true)?;
    Ok(compute_stretch_ms(
        &codec_name,
        &profile,
        sample_rate,
        packets,
        audio_duration_s,
    ))
}

fn probe_audio_for_retime(app_handle: &AppHandle, file_path_str: &str) -> (String, String, u32, u32, u32, u32) {
    let empty = (String::new(), String::new(), 0u32, 0u32, 0u32, 0u32);
    let ffprobe_path = match resolve_ffprobe(Some(app_handle)) {
        Some(p) => p,
        None => return empty,
    };
    let mut cmd = Command::new(&ffprobe_path);
    cmd.args([
        "-v",
        "error",
        "-select_streams",
        "a:0",
        "-show_entries",
        "stream=codec_name,profile,sample_rate,time_base,bit_rate",
        "-of",
        "default=noprint_wrappers=1",
        file_path_str,
    ]);
    configure_command_no_window(&mut cmd);
    let out = match cmd.output() {
        Ok(o) if o.status.success() => o,
        _ => return empty,
    };

    let stdout = String::from_utf8_lossy(&out.stdout);
    let mut codec = String::new();
    let mut profile = String::new();
    let mut sample_rate: u32 = 0;
    let mut tb_num: u32 = 0;
    let mut tb_den: u32 = 0;
    let mut bit_rate: u32 = 0;
    for line in stdout.lines() {
        if let Some(v) = line.strip_prefix("codec_name=") {
            codec = v.trim().to_string();
        } else if let Some(v) = line.strip_prefix("profile=") {
            profile = v.trim().to_string();
        } else if let Some(v) = line.strip_prefix("sample_rate=") {
            sample_rate = v.trim().parse().unwrap_or(0);
        } else if let Some(v) = line.strip_prefix("time_base=") {
            if let Some((n, d)) = v.trim().split_once('/') {
                tb_num = n.parse().unwrap_or(0);
                tb_den = d.parse().unwrap_or(0);
            }
        } else if let Some(v) = line.strip_prefix("bit_rate=") {
            bit_rate = v.trim().parse().unwrap_or(0);
        }
    }
    (codec, profile, sample_rate, tb_num, tb_den, bit_rate)
}

/// Reads total duration in seconds via ffprobe (0.0 when unknown).
fn probe_stream_duration_seconds(ffprobe_path: &str, file_path: &str) -> f64 {
    let mut cmd = Command::new(ffprobe_path);
    cmd.args([
        "-v",
        "error",
        "-show_entries",
        "format=duration",
        "-of",
        "default=noprint_wrappers=1:nokey=1",
        file_path,
    ]);
    configure_command_no_window(&mut cmd);
    match cmd.output() {
        Ok(out) if out.status.success() => String::from_utf8_lossy(&out.stdout)
            .trim()
            .parse::<f64>()
            .unwrap_or(0.0),
        _ => 0.0,
    }
}

/// Normalizes audio timestamps in-place using FFmpeg asetpts/setts.
/// Eliminates cumulative audio-text drift on long recitation sessions.
/// Runs off the main thread and streams progress via the `align-prep` event
/// so the dialog can show a live percentage during long re-encodes.
#[tauri::command]
pub async fn normalize_audio_timestamps(
    app_handle: AppHandle,
    file_path: String,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        normalize_audio_timestamps_impl(&app_handle, file_path)
    })
    .await
    .map_err(|e| format!("Audio normalization task failed: {}", e))?
}

fn normalize_audio_timestamps_impl(app_handle: &AppHandle, file_path: String) -> Result<(), String> {
    let path = Path::new(&file_path);
    if !path.exists() {
        return Err(format!("File not found: {}", file_path));
    }

    let ffmpeg_path = resolve_ffmpeg(Some(app_handle))
        .ok_or_else(|| "ffmpeg binary not found".to_string())?;
    let extension = path
        .extension()
        .and_then(|ext| ext.to_str())
        .unwrap_or("mp4");
    let file_stem = path
        .file_stem()
        .and_then(|stem| stem.to_str())
        .unwrap_or("temp");
    let temp_path = if let Some(parent_dir) = path.parent() {
        parent_dir.join(format!("{}_retime_temp.{}", file_stem, extension))
    } else {
        PathBuf::from(format!("{}_retime_temp.{}", file_stem, extension))
    };
    let backup_path = if let Some(parent_dir) = path.parent() {
        parent_dir.join(format!("{}_retime_backup.{}", file_stem, extension))
    } else {
        PathBuf::from(format!("{}_retime_backup.{}", file_stem, extension))
    };

    let is_audio_only = matches!(
        extension.to_lowercase().as_str(),
        "mp3" | "wav" | "flac" | "aac" | "ogg" | "m4a" | "opus" | "weba"
    );

    let (codec_name, profile, sample_rate, tb_num, tb_den, source_bitrate) =
        probe_audio_for_retime(app_handle, &file_path);
    if codec_name.is_empty() {
        return Ok(());
    }

    let samples_per_frame: u32 = if profile.contains("HE") { 2048 } else { 1024 };
    let can_lossless = codec_name == "aac"
        && !profile.contains("HE")
        && sample_rate > 0
        && tb_num == 1
        && tb_den == sample_rate;

    let temp_str = temp_path.to_string_lossy().to_string();
    let mut args: Vec<String> = vec![
        "-hide_banner".into(),
        "-loglevel".into(),
        "error".into(),
        "-nostats".into(),
        "-progress".into(),
        "pipe:1".into(),
        "-i".into(),
        file_path.clone(),
    ];

    if can_lossless {
        let setts = format!("setts=pts=N*{spf}:dts=N*{spf}", spf = samples_per_frame);
        if is_audio_only {
            args.extend(["-map", "0:a:0", "-c", "copy", "-bsf:a"].map(String::from));
            args.push(setts);
        } else {
            args.extend(
                ["-map", "0:v:0", "-map", "0:a:0", "-c", "copy", "-bsf:a"].map(String::from),
            );
            args.push(setts);
            args.extend(["-movflags", "+faststart"].map(String::from));
        }
    } else {
        let bitrate = if source_bitrate > 0 {
            source_bitrate.to_string()
        } else {
            "128k".to_string()
        };
        if is_audio_only {
            args.extend(["-map", "0:a:0", "-af", "asetpts=N/SR/TB", "-b:a"].map(String::from));
            args.push(bitrate);
        } else {
            args.extend(
                [
                    "-map",
                    "0:v:0",
                    "-map",
                    "0:a:0",
                    "-c:v",
                    "copy",
                    "-af",
                    "asetpts=N/SR/TB",
                    "-c:a",
                    "aac",
                    "-b:a",
                ]
                .map(String::from),
            );
            args.push(bitrate);
            args.extend(["-movflags", "+faststart"].map(String::from));
        }
    }
    args.push("-y".into());
    args.push(temp_str);

    let mut cmd = Command::new(&ffmpeg_path);
    cmd.args(&args);
    configure_command_no_window(&mut cmd);
    cmd.stdin(Stdio::null());
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());

    let emit_prep = |percent: f64, message: &str| {
        let _ = app_handle.emit(
            "align-prep",
            serde_json::json!({
                "stage": "normalize",
                "percent": percent,
                "message": message,
            }),
        );
    };

    let mut child = match cmd.spawn() {
        Ok(child) => child,
        Err(e) => {
            let _ = std::fs::remove_file(&temp_path);
            return Err(format!("Failed to execute FFmpeg: {}", e));
        }
    };

    let stdout_pipe = child
        .stdout
        .take()
        .ok_or("Failed to capture FFmpeg progress stream")?;
    let stderr_pipe = child
        .stderr
        .take()
        .ok_or("Failed to capture FFmpeg error stream")?;

    // Keep a rolling tail of stderr for error reporting.
    let stderr_tail = Arc::new(Mutex::new(String::new()));
    let stderr_tail_clone = Arc::clone(&stderr_tail);
    let stderr_handle = std::thread::spawn(move || {
        for line in BufReader::new(stderr_pipe).lines().flatten() {
            if let Ok(mut buf) = stderr_tail_clone.lock() {
                push_log_tail(&mut buf, &line, 8000);
            }
        }
    });

    emit_prep(0.0, "Normalizing audio timestamps…");

    let ffprobe_path = resolve_ffprobe(Some(app_handle)).unwrap_or_else(|| "ffprobe".to_string());
    let total_us = probe_stream_duration_seconds(&ffprobe_path, &file_path) * 1_000_000.0;
    let mut last_reported: i32 = -1;

    for line in BufReader::new(stdout_pipe).lines() {
        let Ok(line) = line else { break };
        if let Some(raw) = line.trim().strip_prefix("out_time_us=") {
            if total_us > 0.0 {
                if let Ok(us) = raw.trim().parse::<f64>() {
                    let percent = (us / total_us * 100.0).clamp(0.0, 100.0);
                    let rounded = percent.round() as i32;
                    if rounded != last_reported {
                        last_reported = rounded;
                        emit_prep(
                            percent,
                            &format!("Normalizing audio timestamps… {}%", rounded),
                        );
                    }
                }
            }
        }
    }

    let exit_status = child
        .wait()
        .map_err(|e| format!("Failed to wait for FFmpeg: {}", e))?;
    let _ = stderr_handle.join();

    if exit_status.success() {
        emit_prep(100.0, "Audio timestamps normalized");
        let _ = std::fs::remove_file(&backup_path);
        if std::fs::rename(path, &backup_path).is_ok() {
            if std::fs::rename(&temp_path, path).is_ok() {
                let _ = std::fs::remove_file(&backup_path);
                Ok(())
            } else {
                let _ = std::fs::rename(&backup_path, path);
                Err("Failed to replace original audio file after normalization".to_string())
            }
        } else {
            let _ = std::fs::remove_file(&temp_path);
            Err("Failed to backup original audio file".to_string())
        }
    } else {
        let _ = std::fs::remove_file(&temp_path);
        let stderr_text = stderr_tail.lock().map(|s| s.clone()).unwrap_or_default();
        Err(format!(
            "FFmpeg audio normalization failed: {}",
            stderr_text.trim()
        ))
    }
}

pub const DEFAULT_WAVEFORM_SAMPLE_RATE_HZ: u32 = 8000;
pub const DEFAULT_SAMPLES_PER_PEAK: usize = 40; // 8000 Hz / 40 = 200 peaks/sec (5 ms resolution)

/// Converts mono 16-bit signed LE PCM into normalized absolute peak amplitudes
/// (0.0..=1.0) while it streams in, so a long recitation never has to be held in
/// memory as raw audio (about 115 MB for two hours).
struct PeakAccumulator {
    samples_per_peak: usize,
    peaks: Vec<f32>,
    chunk_max: f32,
    sample_count: usize,
    /// First byte of a sample that was split between two reads.
    pending_byte: Option<u8>,
}

impl PeakAccumulator {
    fn new(samples_per_peak: usize) -> Self {
        Self {
            samples_per_peak: samples_per_peak.max(1),
            peaks: Vec::new(),
            chunk_max: 0.0,
            sample_count: 0,
            pending_byte: None,
        }
    }

    fn push_sample(&mut self, sample: i16) {
        let abs_sample = (sample as f32).abs() / 32768.0;
        if abs_sample > self.chunk_max {
            self.chunk_max = abs_sample;
        }
        self.sample_count += 1;
        if self.sample_count >= self.samples_per_peak {
            self.peaks.push(self.chunk_max);
            self.chunk_max = 0.0;
            self.sample_count = 0;
        }
    }

    fn push_bytes(&mut self, mut bytes: &[u8]) {
        if let Some(low) = self.pending_byte.take() {
            let Some((&high, rest)) = bytes.split_first() else {
                self.pending_byte = Some(low);
                return;
            };
            self.push_sample(i16::from_le_bytes([low, high]));
            bytes = rest;
        }
        let samples = bytes.chunks_exact(2);
        self.pending_byte = samples.remainder().first().copied();
        for sample in samples {
            self.push_sample(i16::from_le_bytes([sample[0], sample[1]]));
        }
    }

    fn finish(mut self) -> Vec<f32> {
        if self.sample_count > 0 {
            self.peaks.push(self.chunk_max);
        }
        self.peaks
    }
}

/// Extracts a high-resolution waveform peak array (200 peaks/sec normalized 0.0-1.0)
/// downsampled to 8kHz using FFmpeg for Audacity-style crisp speech and silence detail.
#[tauri::command]
pub async fn get_audio_waveform(app_handle: AppHandle, file_path: String) -> Result<Vec<f32>, String> {
    // ffmpeg.decode + exit wait is blocking: keep it off the async runtime.
    tauri::async_runtime::spawn_blocking(move || get_audio_waveform_impl(&app_handle, file_path))
        .await
        .map_err(|e| format!("Audio waveform task failed: {}", e))?
}

fn get_audio_waveform_impl(app_handle: &AppHandle, file_path: String) -> Result<Vec<f32>, String> {
    let path = Path::new(&file_path);
    if !path.exists() {
        return Err(format!("Audio file not found: {}", file_path));
    }

    let ffmpeg_bin = resolve_ffmpeg(Some(app_handle))
        .ok_or_else(|| "FFmpeg binary not found on system".to_string())?;

    let mut cmd = Command::new(&ffmpeg_bin);
    let filter_arg = format!("aresample={}", DEFAULT_WAVEFORM_SAMPLE_RATE_HZ);
    cmd.args([
        "-i",
        &file_path,
        "-ac",
        "1",
        "-filter:a",
        &filter_arg,
        "-map",
        "0:a",
        "-c:a",
        "pcm_s16le",
        "-f",
        "s16le",
        "-",
    ]);
    configure_command_no_window(&mut cmd);
    cmd.stdin(Stdio::null());
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());

    let mut child = cmd.spawn().map_err(|e| format!("Unable to execute ffmpeg: {}", e))?;
    let mut stdout_pipe = child.stdout.take().ok_or("Failed to capture FFmpeg audio stream")?;
    let stderr_pipe = child.stderr.take().ok_or("Failed to capture FFmpeg error stream")?;

    // Both pipes must be drained at the same time, or FFmpeg blocks on a full one.
    let stderr_handle = std::thread::spawn(move || {
        let mut tail = String::new();
        let mut reader = BufReader::new(stderr_pipe);
        let mut line = Vec::new();
        while matches!(reader.read_until(b'\n', &mut line), Ok(read) if read > 0) {
            push_log_tail(&mut tail, String::from_utf8_lossy(&line).trim_end(), 8000);
            line.clear();
        }
        tail
    });

    let mut peaks = PeakAccumulator::new(DEFAULT_SAMPLES_PER_PEAK);
    let mut buffer = vec![0u8; 64 * 1024];
    let read_error = loop {
        match stdout_pipe.read(&mut buffer) {
            Ok(0) => break None,
            Ok(read) => peaks.push_bytes(&buffer[..read]),
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
            Err(e) => break Some(e),
        }
    };
    if read_error.is_some() {
        let _ = child.kill();
    }

    let status = child
        .wait()
        .map_err(|e| format!("Failed to wait for ffmpeg: {}", e))?;
    let stderr_text = stderr_handle.join().unwrap_or_default();
    if let Some(e) = read_error {
        return Err(format!("Failed reading audio from ffmpeg: {}", e));
    }
    if !status.success() {
        return Err(format!("FFmpeg error extracting waveform: {}", stderr_text));
    }

    Ok(peaks.finish())
}

/// Returns exact audio duration in milliseconds via ffprobe (matches QuranCaption commands::media::get_duration).
/// Runs off the main thread so a slow disk never freezes the window.
#[tauri::command]
pub async fn get_duration(app_handle: AppHandle, file_path: String) -> Result<i64, String> {
    tauri::async_runtime::spawn_blocking(move || get_duration_impl(&app_handle, &file_path))
        .await
        .map_err(|e| format!("Audio duration task failed: {}", e))?
}

fn get_duration_impl(app_handle: &AppHandle, file_path: &str) -> Result<i64, String> {
    let path = Path::new(file_path);
    if !path.exists() {
        return Ok(-1);
    }

    let ffprobe_path = resolve_ffprobe(Some(app_handle))
        .ok_or_else(|| "ffprobe binary not found".to_string())?;

    let mut cmd = Command::new(&ffprobe_path);
    cmd.args([
        "-v",
        "quiet",
        "-show_entries",
        "format=duration",
        "-of",
        "csv=p=0",
        file_path,
    ]);
    configure_command_no_window(&mut cmd);

    match cmd.output() {
        Ok(result) => {
            if result.status.success() {
                let output_str = String::from_utf8_lossy(&result.stdout);
                let duration_line = output_str.trim();
                if let Ok(duration_seconds) = duration_line.parse::<f64>() {
                    Ok((duration_seconds * 1000.0).round() as i64)
                } else {
                    Err("Unable to parse duration from ffprobe output".to_string())
                }
            } else {
                let stderr = String::from_utf8_lossy(&result.stderr);
                Err(format!("ffprobe execution failed: {}", stderr.trim()))
            }
        }
        Err(e) => Err(format!("Unable to execute ffprobe: {}", e)),
    }
}

#[derive(serde::Deserialize)]
pub struct AudioSplitSegment {
    pub surah_number: u32,
    pub start: f64,
    pub end: f64,
}

#[derive(serde::Serialize)]
pub struct AudioSplitResult {
    pub surah_number: u32,
    pub path: String,
    pub duration_seconds: f64,
    pub size_bytes: u64,
}

/// Splits one shared audio recording into sample-accurate per-surah MP3 files
/// inside the app data cache (`audio_splits/<fingerprint>/NNN.mp3`).
#[tauri::command]
pub async fn split_audio_segments(
    app_handle: AppHandle,
    file_path: String,
    segments: Vec<AudioSplitSegment>,
) -> Result<Vec<AudioSplitResult>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        split_audio_segments_impl(&app_handle, file_path, segments)
    })
    .await
    .map_err(|e| format!("Audio split task failed: {}", e))?
}

fn split_audio_segments_impl(
    app_handle: &AppHandle,
    file_path: String,
    segments: Vec<AudioSplitSegment>,
) -> Result<Vec<AudioSplitResult>, String> {
    use std::collections::hash_map::DefaultHasher;
    use std::hash::{Hash, Hasher};

    let source = Path::new(&file_path);
    if !source.is_file() {
        return Err(format!("Audio file not found: {}", file_path));
    }
    if segments.is_empty() {
        return Ok(Vec::new());
    }

    let ffmpeg_path = resolve_ffmpeg(Some(app_handle))
        .ok_or_else(|| "ffmpeg binary not found".to_string())?;
    let meta = std::fs::metadata(source)
        .map_err(|e| format!("Failed to read audio metadata: {}", e))?;
    let modified_nanos = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);

    let mut hasher = DefaultHasher::new();
    file_path.hash(&mut hasher);
    meta.len().hash(&mut hasher);
    modified_nanos.hash(&mut hasher);
    for seg in &segments {
        if !seg.start.is_finite() || !seg.end.is_finite() || seg.start < 0.0 || seg.end <= seg.start + 0.01 {
            return Err(format!(
                "Invalid split bounds for Surah {}: [{}, {}]",
                seg.surah_number, seg.start, seg.end
            ));
        }
        seg.surah_number.hash(&mut hasher);
        ((seg.start * 1000.0).round() as i64).hash(&mut hasher);
        ((seg.end * 1000.0).round() as i64).hash(&mut hasher);
    }

    let cache_dir = app_handle
        .path()
        .app_data_dir()
        .map_err(|e| format!("Unable to resolve app data directory: {}", e))?
        .join("audio_splits")
        .join(format!("{:016x}", hasher.finish()));
    std::fs::create_dir_all(&cache_dir)
        .map_err(|e| format!("Failed to create audio split cache dir: {}", e))?;

    let (codec, _, _, _, _, bit_rate) = probe_audio_for_retime(app_handle, &file_path);
    let quality_args: [String; 2] = if codec == "mp3" && bit_rate > 0 {
        ["-b:a".into(), bit_rate.clamp(64_000, 192_000).to_string()]
    } else {
        ["-q:a".into(), "3".into()]
    };

    let targets: Vec<(usize, &AudioSplitSegment, PathBuf, PathBuf)> = segments
        .iter()
        .enumerate()
        .map(|(idx, seg)| {
            let out = cache_dir.join(format!("{:03}.mp3", seg.surah_number));
            let part = cache_dir.join(format!("{:03}.part.mp3", seg.surah_number));
            (idx, seg, out, part)
        })
        .collect();

    let mut missing: Vec<_> = targets
        .iter()
        .filter(|(_, _, out, _)| !out.is_file() || std::fs::metadata(out).map(|m| m.len() == 0).unwrap_or(true))
        .collect();
    missing.sort_by(|a, b| a.1.end.total_cmp(&b.1.end));

    for chunk in missing.chunks(12) {
        let batch_max_end = chunk.iter().map(|t| t.1.end).fold(0.0_f64, f64::max) + 0.5;
        let mut filter = String::new();
        if chunk.len() == 1 {
            let seg = chunk[0].1;
            filter.push_str(&format!(
                "[0:a:0]atrim=start={:.3}:end={:.3},asetpts=PTS-STARTPTS[o0]",
                seg.start, seg.end
            ));
        } else {
            filter.push_str(&format!("[0:a:0]asplit={}", chunk.len()));
            for i in 0..chunk.len() {
                filter.push_str(&format!("[s{}]", i));
            }
            for (i, entry) in chunk.iter().enumerate() {
                let seg = entry.1;
                filter.push_str(&format!(
                    ";[s{}]atrim=start={:.3}:end={:.3},asetpts=PTS-STARTPTS[o{}]",
                    i, seg.start, seg.end, i
                ));
            }
        }

        let mut args: Vec<String> = vec![
            "-hide_banner".into(),
            "-loglevel".into(),
            "error".into(),
            "-nostats".into(),
            "-t".into(),
            format!("{:.3}", batch_max_end),
            "-i".into(),
            file_path.clone(),
            "-filter_complex".into(),
            filter,
        ];

        for (i, entry) in chunk.iter().enumerate() {
            args.extend([
                "-map".into(),
                format!("[o{}]", i),
                "-vn".into(),
                "-c:a".into(),
                "libmp3lame".into(),
                quality_args[0].clone(),
                quality_args[1].clone(),
                "-write_xing".into(),
                "1".into(),
                "-f".into(),
                "mp3".into(),
                "-y".into(),
                entry.3.to_string_lossy().to_string(),
            ]);
        }

        let mut cmd = Command::new(&ffmpeg_path);
        cmd.args(&args);
        configure_command_no_window(&mut cmd);
        let output = match cmd.output() {
            Ok(out) => out,
            Err(e) => {
                for entry in chunk {
                    let _ = std::fs::remove_file(&entry.3);
                }
                return Err(format!("Failed to execute FFmpeg: {}", e));
            }
        };
        if !output.status.success() {
            for entry in chunk {
                let _ = std::fs::remove_file(&entry.3);
            }
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(format!("FFmpeg split failed: {}", stderr.trim()));
        }
        for entry in chunk {
            if let Err(e) = std::fs::rename(&entry.3, &entry.2) {
                let _ = std::fs::remove_file(&entry.3);
                return Err(format!("Failed to finalize split MP3 for Surah {}: {}", entry.1.surah_number, e));
            }
        }
    }

    let mut results = Vec::with_capacity(targets.len());
    for (_, seg, out, _) in targets {
        let size_bytes = std::fs::metadata(&out)
            .map(|m| m.len())
            .map_err(|e| format!("Missing split MP3 for Surah {}: {}", seg.surah_number, e))?;
        results.push(AudioSplitResult {
            surah_number: seg.surah_number,
            path: out.to_string_lossy().to_string(),
            duration_seconds: ((seg.end - seg.start) * 1000.0).round() / 1000.0,
            size_bytes,
        });
    }
    Ok(results)
}

#[cfg(test)]
mod tests {
    use super::{collect_media_tool_candidates, push_log_tail, PeakAccumulator};
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn log_tail_never_cuts_inside_an_arabic_character() {
        let mut buf = String::new();
        for _ in 0..40 {
            push_log_tail(&mut buf, "سورة البقرة.mp3: x", 101);
            assert!(buf.len() <= 101);
        }
        assert!(buf.ends_with("سورة البقرة.mp3: x\n"));
    }

    #[test]
    fn peak_accumulator_preserves_silences_and_peaks_for_any_read_size() {
        // 8 samples (4 per peak): [0, 0, 0, 0] -> 0.0, [16384, -32768, 100, 0] -> 1.0
        let samples: [i16; 8] = [0, 0, 0, 0, 16384, -32768, 100, 0];
        let mut bytes = Vec::with_capacity(samples.len() * 2);
        for s in samples {
            bytes.extend_from_slice(&s.to_le_bytes());
        }
        for read_size in 1..=bytes.len() {
            let mut accumulator = PeakAccumulator::new(4);
            for part in bytes.chunks(read_size) {
                accumulator.push_bytes(part);
            }
            let peaks = accumulator.finish();
            assert_eq!(peaks.len(), 2, "read size {read_size}");
            assert_eq!(peaks[0], 0.0);
            assert!((peaks[1] - 1.0).abs() < 1e-6);
        }

        // An unfinished last window still counts as one peak.
        let mut accumulator = PeakAccumulator::new(4);
        accumulator.push_bytes(&bytes[..10]);
        assert_eq!(accumulator.finish().len(), 2);
    }

    #[test]
    fn collect_media_tool_candidates_prefers_bundled_resource_binary() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let temp_root = std::env::temp_dir().join(format!("waveform_test_{}", nanos));
        let res_bin = temp_root.join("resources").join("binaries");
        let exe_bin = temp_root.join("exe").join("binaries");
        fs::create_dir_all(&res_bin).unwrap();
        fs::create_dir_all(&exe_bin).unwrap();

        let bundled = res_bin.join("ffmpeg");
        let adjacent = exe_bin.join("ffmpeg");
        fs::write(&bundled, b"").unwrap();
        fs::write(&adjacent, b"").unwrap();

        let candidates = collect_media_tool_candidates(
            Some(&temp_root.join("resources")),
            Some(&temp_root.join("exe")),
            "ffmpeg",
            "ffmpeg",
            &[],
        );

        assert_eq!(candidates.first().map(String::as_str), Some(bundled.to_string_lossy().as_ref()));
        assert!(candidates.contains(&adjacent.to_string_lossy().to_string()));
        assert_eq!(candidates.last().map(String::as_str), Some("ffmpeg"));

        let _ = fs::remove_dir_all(&temp_root);
    }
}

