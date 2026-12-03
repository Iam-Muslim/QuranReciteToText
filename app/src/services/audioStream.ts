/**
 * Audio loading policy.
 *
 * Remote datasets must stream: the studio reads a few KB of metadata for the
 * duration and lets the <audio> element buffer ahead, instead of downloading
 * the whole recitation to decode peaks. This module keeps that decision pure
 * and testable; `usePlaybackTransport` only performs the I/O.
 */

export type AudioLoadStrategy =
  | 'native-peaks'
  | 'local-decode'
  | 'stored-peaks'
  | 'remote-envelope';

export interface AudioLoadInput {
  isRemote: boolean;
  /** A real on-disk path handled by the Tauri asset protocol, not a blob URL. */
  isNativeFile: boolean;
  /** Duration known from project JSON, cached peaks, or a metadata probe. */
  knownDuration: number;
  hasStoredPeaks: boolean;
}

export interface AudioLoadPlan {
  strategy: AudioLoadStrategy;
  /** Probe the container header only; never fetch the media body for this. */
  needsDurationProbe: boolean;
}

/**
 * True for Tauri local asset URLs (`asset://...`, `http(s)://asset.localhost/...`)
 * and in-memory browser URLs (`blob:`, `data:`) that never hit the network.
 */
export function isLocalAssetUrl(url: string): boolean {
  const trimmed = url.trim();
  return /^(?:asset:|https?:\/\/asset\.localhost(?:\/|$)|blob:|data:)/i.test(trimmed);
}

export function isRemoteAudioUrl(url: string): boolean {
  const trimmed = url.trim();
  if (isLocalAssetUrl(trimmed)) return false;
  // Local loopback proxy URLs (http://127.0.0.1:.../stream/...) serve cached remote streams.
  return /^https?:/i.test(trimmed);
}

/**
 * Builds a lightweight waveform envelope directly from aligned word/intro timings
 * so remote streams render meaningful speech activity without downloading the audio file.
 * Keeps silent gaps strictly at 0 so pauses drop cleanly to the center baseline.
 */
export function deriveTimingEnvelopePeaks(
  surah: {
    intro?: { words?: ReadonlyArray<{ start: number; end: number }> };
    ayahs?: ReadonlyArray<{ segments?: ReadonlyArray<{ words?: ReadonlyArray<{ start: number; end: number }> }> }>;
  } | null | undefined,
  durationSeconds: number,
  maxBuckets = 16000,
): number[] | null {
  if (!surah || !(durationSeconds > 0)) return null;
  const intervals: Array<{ start: number; end: number }> = [];
  for (const w of surah.intro?.words ?? []) {
    if (Number.isFinite(w.start) && Number.isFinite(w.end) && w.end > w.start) {
      intervals.push({ start: w.start, end: w.end });
    }
  }
  for (const ayah of surah.ayahs ?? []) {
    for (const seg of ayah.segments ?? []) {
      for (const w of seg.words ?? []) {
        if (Number.isFinite(w.start) && Number.isFinite(w.end) && w.end > w.start) {
          intervals.push({ start: w.start, end: w.end });
        }
      }
    }
  }
  if (intervals.length === 0) return null;

  const buckets = Math.max(480, Math.min(maxBuckets, Math.round(durationSeconds * 60)));
  const peaks = new Array<number>(buckets).fill(0);
  for (const { start, end } of intervals) {
    const from = Math.max(0, Math.floor((start / durationSeconds) * buckets));
    const to = Math.min(buckets - 1, Math.floor((end / durationSeconds) * buckets));
    const span = Math.max(1, to - from);
    for (let i = from; i <= to; i++) {
      // Smooth speech-activity contour inside active words only; silence stays 0.
      const progress = to > from ? (i - from) / span : 0.5;
      const edgeTaper = Math.pow(Math.sin(Math.PI * progress), 0.75);
      const syllablePulse = 0.72 + 0.28 * Math.abs(Math.sin(Math.PI * progress * 3));
      const shape = Math.min(0.85, 0.78 * edgeTaper * syllablePulse);
      if (shape > peaks[i]) peaks[i] = Number(shape.toFixed(3));
    }
  }
  return peaks;
}

export function planAudioLoad(input: AudioLoadInput): AudioLoadPlan {
  const hasDuration = Number.isFinite(input.knownDuration) && input.knownDuration > 0;

  // Real local files on disk always win so they get crisp FFmpeg waveform peaks
  // regardless of asset URL scheme (e.g. Windows http://asset.localhost/...).
  if (input.isNativeFile) {
    return {
      strategy: 'native-peaks',
      needsDurationProbe: false,
    };
  }

  if (input.isRemote) {
    return {
      strategy: input.hasStoredPeaks && hasDuration ? 'stored-peaks' : 'remote-envelope',
      needsDurationProbe: !hasDuration,
    };
  }

  return {
    strategy: 'local-decode',
    needsDurationProbe: false,
  };
}

/**
 * Reads only the container metadata. The result is the audio duration, or 0
 * when the browser cannot determine it; callers then fall back to the waveform
 * derived from word timings.
 */
export function probeRemoteAudioDuration(url: string, timeoutMs = 8000): Promise<number> {
  if (typeof Audio === 'undefined') return Promise.resolve(0);

  return new Promise(resolve => {
    const audio = new Audio();
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finish = (seconds: number) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      audio.removeEventListener('loadedmetadata', onMetadata);
      audio.removeEventListener('error', onError);
      audio.removeAttribute('src');
      audio.load();
      resolve(Number.isFinite(seconds) && seconds > 0 ? seconds : 0);
    };

    const onMetadata = () => finish(audio.duration);
    const onError = () => finish(0);

    timer = setTimeout(() => finish(0), timeoutMs);
    audio.preload = 'metadata';
    audio.addEventListener('loadedmetadata', onMetadata, { once: true });
    audio.addEventListener('error', onError, { once: true });
    audio.src = url;
  });
}
