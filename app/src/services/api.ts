/**
 * Direct Tauri IPC Bridge for Quran Recite2Text.
 *
 * All commands are executed directly through native Rust IPC without HTTP or port bindings.
 */

import { convertFileSrc } from '@tauri-apps/api/core';

export function isTauriEnvironment(): boolean {
  if (typeof window === 'undefined') return false;
  const w = window as any;
  return Boolean(
    w.__TAURI_INTERNALS__ ||
    w.__TAURI__ ||
    (window.location && (window.location.protocol === 'tauri:' || window.location.hostname === 'tauri.localhost'))
  );
}

async function getInvoke() {
  if (!isTauriEnvironment()) {
    throw new Error('This action requires running inside the Quran Recite Studio desktop application.');
  }
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke;
}

function requireFilePath(path: string): string {
  const trimmed = path.trim();
  if (trimmed.length === 0) throw new Error('A file path is required.');
  return trimmed;
}

function requireNumber(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`Native command returned an invalid ${field}.`);
  }
  return value;
}

// ── Alignment ─────────────────────────────────────────────────────────────────

interface AlignRequest {
  audio_path?: string;
  fast?: boolean;
  qiraat?: string;
  letter_timing?: boolean;
}

/**
 * Starts recitation alignment via Rust native process execution.
 * Real-time progress is streamed via the `align-event` Tauri channel.
 */
export async function runAlign(request: AlignRequest): Promise<void> {
  const invoke = await getInvoke();
  await invoke('run_align', { request });
}

export async function warmAlignEngine(fast = true): Promise<void> {
  if (!isTauriEnvironment()) return;
  const invoke = await getInvoke();
  await invoke('warm_align', { fast });
}

export async function stopAlign(): Promise<void> {
  const invoke = await getInvoke();
  await invoke('stop_align');
}

/**
 * Freezes the running alignment worker exactly where it is (VAD, ASR, CTC or
 * matching). The engine keeps all partial state in memory and continues from
 * the same point on resume.
 *
 * Returns false when the engine is between files; the caller should then hold
 * the batch queue instead of suspending the (idle) worker.
 */
export async function pauseAlign(): Promise<boolean> {
  const invoke = await getInvoke();
  return invoke<boolean>('pause_align');
}

export async function resumeAlign(): Promise<boolean> {
  const invoke = await getInvoke();
  return invoke<boolean>('resume_align');
}

/**
 * True when the local alignment engine (Python + models) is installed.
 * Import-Timing workflows work fully without it.
 */
export async function isEngineInstalled(): Promise<boolean> {
  const invoke = await getInvoke();
  return invoke('is_engine_installed');
}

// ── Projects ──────────────────────────────────────────────────────────────────

export async function listProjects(): Promise<{ projects: any[] }> {
  const invoke = await getInvoke();
  return invoke('list_projects');
}

export async function loadProject(file: string): Promise<any> {
  const invoke = await getInvoke();
  return invoke('load_project', { file });
}

export async function saveProject(file: string, data: any): Promise<void> {
  const invoke = await getInvoke();
  await invoke('save_project', { request: { file, data } });
}

export async function createProject(name: string, data: any): Promise<{ file: string; path: string }> {
  const invoke = await getInvoke();
  const result: unknown = await invoke('create_project', { request: { name, data } });
  if (typeof result !== 'object' || result === null) {
    throw new Error('create_project returned an invalid response.');
  }
  const response = result as Record<string, unknown>;
  if (typeof response.file !== 'string' || typeof response.path !== 'string') {
    throw new Error('create_project must return both file and path.');
  }
  return { file: response.file, path: response.path };
}

export async function deleteProject(file: string): Promise<void> {
  const invoke = await getInvoke();
  await invoke('delete_project', { request: { file } });
}

export async function duplicateProject(file: string): Promise<{ file: string }> {
  const invoke = await getInvoke();
  return invoke('duplicate_project', { request: { file } });
}

export async function saveFileToPath(path: string, content: string): Promise<void> {
  const invoke = await getInvoke();
  await invoke('save_file_to_path', { request: { path, content } });
}

export async function readTextFile(path: string): Promise<string> {
  const invoke = await getInvoke();
  return invoke('read_text_file', { request: { path } });
}

// ── Audio / Media ─────────────────────────────────────────────────────────────

export async function scanAudioDir(dir_path: string): Promise<any> {
  const invoke = await getInvoke();
  return invoke('scan_audio_dir', { request: { dir_path } });
}

/**
 * Fast FFmpeg peak extraction (QuranCaption WaveformService model).
 * Extracts 100 normalized peaks/sec downsampled at 4kHz in ~20ms with 0MB WebAudio RAM.
 */
export async function getAudioWaveform(filePath: string): Promise<number[]> {
  const invoke = await getInvoke();
  const peaks: unknown = await invoke('get_audio_waveform', { filePath: requireFilePath(filePath) });
  if (!Array.isArray(peaks) || peaks.some(peak => typeof peak !== 'number' || !Number.isFinite(peak))) {
    throw new Error('get_audio_waveform returned invalid peaks.');
  }
  return peaks as number[];
}

/**
 * Checks if audio container duration drifts from decoded PCM duration.
 * Returns stretch in milliseconds. Stretch > 500ms indicates MP3/M4A PTS drift.
 */
export async function audioTimestampStretchMs(filePath: string): Promise<number> {
  const invoke = await getInvoke();
  const result: unknown = await invoke('audio_timestamp_stretch_ms', { filePath: requireFilePath(filePath) });
  return requireNumber(result, 'audio_timestamp_stretch_ms');
}

/**
 * In-place audio timestamp normalization (PTS = real audio content time).
 * Fixes cumulative subtitle / word timing drift on long recitations.
 */
export async function normalizeAudioTimestamps(filePath: string): Promise<void> {
  const invoke = await getInvoke();
  await invoke('normalize_audio_timestamps', { filePath: requireFilePath(filePath) });
}

/**
 * Returns exact duration of audio/video file in milliseconds via ffprobe (matches QuranCaption commands::media::get_duration).
 */
export async function getDuration(filePath: string): Promise<number> {
  const invoke = await getInvoke();
  const result: unknown = await invoke('get_duration', { filePath: requireFilePath(filePath) });
  const duration = requireNumber(result, 'get_duration');
  if (duration <= 0) throw new Error(`Invalid audio duration: ${duration}ms.`);
  return duration;
}


/**
 * Picks the best playable audio source for a surah-like record.
 * - Session URLs (blob:/data:/https:/asset:) win — they already resolve.
 * - Real filesystem paths go through the native asset protocol (desktop only).
 * - A bare "name.ext" is NOT a filesystem path (browser-imported sessions).
 *
 * Never throws: a project whose audio moved, or a desktop path opened in the
 * browser, must still open with its timings. Callers treat '' as "no audio".
 */
export function resolveAudioSourceUrl(source: {
  audio_file?: string | null;
  audio_url?: string | null;
}): string {
  const audioUrl = source.audio_url?.trim() ?? '';
  if (audioUrl.length > 0) {
    if (/^(blob|data|https?|asset):/.test(audioUrl)) return audioUrl;
    console.warn(`Ignoring unsupported audio URL: ${audioUrl}`);
    return '';
  }

  const audioFile = source.audio_file?.trim() ?? '';
  if (audioFile.length === 0) return '';
  if (!/[\\/:]/.test(audioFile)) return '';
  try {
    return getAudioStreamUrl(audioFile);
  } catch (error) {
    // Desktop path opened in the web build — timings-only until audio is attached.
    console.warn(error instanceof Error ? error.message : String(error));
    return '';
  }
}

/**
 * Returns an audio stream URL using the zero-overhead native Tauri asset protocol.
 * Conforms 1:1 to QuranCaption asset protocol standards.
 */
export function getAudioStreamUrl(filePath: string): string {
  const source = filePath.trim();
  if (source.length === 0) return '';
  if (/^(https?|blob|data|asset):/.test(source)) return source;
  if (!isTauriEnvironment()) {
    throw new Error(`Cannot resolve local audio path "${source}" outside the desktop application.`);
  }
  return convertFileSrc(source);
}

/**
 * Wraps a remote HTTP(S) audio URL in the desktop loopback Range proxy so
 * playback streams in cached 512 KB chunks and carries HF auth tokens when set.
 */
export async function resolveRemoteAudioProxyUrl(url: string, token?: string): Promise<string> {
  const trimmed = url.trim();
  if (!trimmed || !isTauriEnvironment()) return trimmed;
  if (!/^https?:/i.test(trimmed)) return trimmed;
  // Never route Tauri local asset URLs or existing loopback proxy URLs through the remote HTTP proxy.
  if (/^https?:\/\/(?:asset\.localhost|127\.0\.0\.1|localhost)(?:[:/]|$)/i.test(trimmed)) {
    return trimmed;
  }
  try {
    const invoke = await getInvoke();
    return await invoke<string>('resolve_remote_audio_proxy_url', {
      url: trimmed,
      token: token?.trim() || null,
    });
  } catch (error) {
    console.warn('Could not initialize local audio stream proxy, falling back to direct URL:', error);
    return trimmed;
  }
}

export interface AudioSplitSegmentInput {
  surah_number: number;
  start: number;
  end: number;
}

export interface AudioSplitSegmentResult {
  surah_number: number;
  path: string;
  duration_seconds: number;
  size_bytes: number;
}

/**
 * Splits a multi-surah audio recording into sample-accurate per-surah MP3 files
 * cached in the app data directory (desktop only).
 */
export async function splitAudioSegments(
  filePath: string,
  segments: AudioSplitSegmentInput[],
): Promise<AudioSplitSegmentResult[]> {
  const invoke = await getInvoke();
  return invoke<AudioSplitSegmentResult[]>('split_audio_segments', {
    filePath,
    segments,
  });
}

// ── System ────────────────────────────────────────────────────────────────────

export async function revealInExplorer(path: string): Promise<void> {
  const invoke = await getInvoke();
  await invoke('reveal_in_explorer', { request: { path } });
}

/**
 * Queries byte lengths for local file paths via native stat without reading file contents.
 */
export async function getLocalFileSizes(paths: string[]): Promise<Array<number | null>> {
  if (paths.length === 0 || !isTauriEnvironment()) {
    return paths.map(() => null);
  }
  const invoke = await getInvoke();
  const sizes = await invoke<Array<number | null>>('get_file_sizes', { paths });
  return Array.isArray(sizes) ? sizes : paths.map(() => null);
}

