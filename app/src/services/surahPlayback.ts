import type { AlignedWord, StudioLoopMode, SurahItem } from '../types/aligner';
import { resolveAudioSourceUrl } from './api';

export interface SurahTimeBounds {
  start: number;
  end: number;
  initialAyahNumber: number | null;
}

export interface NextSurahResolution {
  surah: SurahItem;
  sameAudio: boolean;
  startTime: number;
  bounds: SurahTimeBounds | null;
}

export interface SurahAdvanceDecision {
  action: 'none' | 'advance';
  target?: NextSurahResolution;
  /**
   * True when the next surah shares the active audio and sits close enough
   * to the playhead that playback can flow continuously without seeking.
   */
  seamless?: boolean;
}

/** Max silence gap (seconds) that playback can coast across without seeking. */
export const SEAMLESS_GAP_THRESHOLD_SECONDS = 0.35;

/** Overhang after `bounds.end` before seeking into a gap, so the last word is not clipped. */
const SAME_AUDIO_END_GRACE_SECONDS = 0.08;

/** Grace window past `bounds.end` when trailing silence precedes EOF of another audio. */
const CROSS_AUDIO_TAIL_GRACE_SECONDS = 0.35;

/** If an audio file ends within this distance of `bounds.end`, let EOF/`finish` drive the switch. */
const NATURAL_EOF_TAIL_WINDOW_SECONDS = 2.0;

/** Max time past `bounds.end` where playback is still considered at the surah's natural end. */
export const END_CROSSING_GRACE_SECONDS = 0.5;

/**
 * Computes the playable `[start, end]` timeline interval of a surah in its audio.
 * Returns `null` when the surah has no usable verse or intro timing markers yet.
 */
export function getSurahTimeBounds(surah: SurahItem | null | undefined): SurahTimeBounds | null {
  if (!surah) return null;

  let minStart = Number.POSITIVE_INFINITY;
  let maxEnd = Number.NEGATIVE_INFINITY;
  let initialAyahNumber: number | null = null;

  const intro = surah.intro;
  if (intro) {
    const introWords = Array.isArray(intro.words) ? intro.words : [];
    const hasIntroWords = introWords.length > 0;
    const explicitValid =
      Number.isFinite(intro.start) &&
      Number.isFinite(intro.end) &&
      intro.end > intro.start;
    if (hasIntroWords || explicitValid) {
      const firstWordStart = hasIntroWords && Number.isFinite(introWords[0].start)
        ? introWords[0].start
        : undefined;
      const lastWordEnd = hasIntroWords && Number.isFinite(introWords[introWords.length - 1].end)
        ? introWords[introWords.length - 1].end
        : undefined;

      const introStart =
        Number.isFinite(intro.start) && (intro.start > 0 || !hasIntroWords || firstWordStart === 0)
          ? intro.start
          : (firstWordStart ?? 0);
      const introEnd =
        Number.isFinite(intro.end) && intro.end > introStart
          ? intro.end
          : Math.max(introStart, lastWordEnd ?? introStart);

      if (Number.isFinite(introStart) && Number.isFinite(introEnd)) {
        minStart = Math.max(0, introStart);
        maxEnd = Math.max(minStart, introEnd);
        initialAyahNumber = 0;
      }
    }
  }

  for (const ayah of surah.ayahs || []) {
    const wordStarts: number[] = [];
    const wordEnds: number[] = [];
    const segStarts: number[] = [];
    const segEnds: number[] = [];

    for (const seg of ayah.segments || []) {
      if (Number.isFinite(seg.start)) segStarts.push(seg.start);
      if (Number.isFinite(seg.end)) segEnds.push(seg.end);
      for (const word of seg.words || []) {
        if (Number.isFinite(word.start)) wordStarts.push(word.start);
        if (Number.isFinite(word.end)) wordEnds.push(word.end);
      }
    }

    const fallbackStart = wordStarts.length > 0
      ? Math.min(...wordStarts)
      : (segStarts.length > 0 ? Math.min(...segStarts) : undefined);
    const fallbackEnd = wordEnds.length > 0
      ? Math.max(...wordEnds)
      : (segEnds.length > 0 ? Math.max(...segEnds) : undefined);

    const rawStart = Number.isFinite(ayah.start) && (ayah.start > 0 || fallbackStart === undefined || fallbackStart === 0)
      ? ayah.start
      : fallbackStart;
    const rawEnd = Number.isFinite(ayah.end) && (rawStart === undefined || ayah.end >= rawStart)
      ? ayah.end
      : fallbackEnd;

    if (rawStart === undefined || !Number.isFinite(rawStart)) continue;
    const clampedStart = Math.max(0, rawStart);
    const clampedEnd = rawEnd !== undefined && Number.isFinite(rawEnd)
      ? Math.max(clampedStart, rawEnd)
      : clampedStart;

    if (clampedStart < minStart) {
      minStart = clampedStart;
      initialAyahNumber = ayah.ayah;
    }
    if (clampedEnd > maxEnd) {
      maxEnd = clampedEnd;
    }
  }

  if (!Number.isFinite(minStart) || !Number.isFinite(maxEnd)) {
    return null;
  }

  // If intro has identical start to the first verse, highlight the verse itself.
  if (initialAyahNumber === 0 && surah.ayahs && surah.ayahs.length > 0) {
    const firstAyah = surah.ayahs[0];
    if (Number.isFinite(firstAyah.start) && Math.abs(firstAyah.start - minStart) < 0.001) {
      initialAyahNumber = firstAyah.ayah;
    }
  }

  return {
    start: minStart,
    end: Math.max(minStart, maxEnd),
    initialAyahNumber,
  };
}

/**
 * Returns a canonical identifier for the audio backing a surah so shared
 * multi-surah recordings can be matched reliably across Tauri and browser sessions.
 */
export function getSurahAudioKey(surah: SurahItem | null | undefined): string | null {
  if (!surah) return null;
  try {
    const resolved = resolveAudioSourceUrl(surah).trim();
    if (resolved.length > 0) return `url:${resolved}`;
  } catch {
    // Fall back to normalized audio_file below when runtime has no URL resolver.
  }

  const file = surah.audio_file?.trim() ?? '';
  if (file.length > 0) {
    return `file:${file.replace(/\\/g, '/')}`;
  }
  return null;
}

/**
 * Picks the next surah after `currentSurahNumber`:
 * 1. If other timed surahs share the same audio, advance chronologically along
 *    that audio timeline (handling multi-surah JSONs even if unordered in the sidebar).
 * 2. Once all later surahs on the current audio have finished (or for single-surah audio),
 *    advance in Surah-tab row order to the next entry from a different audio,
 *    preventing backward loops into earlier segments of an unordered shared audio.
 */
export function findNextSurahToPlay(
  surahs: SurahItem[],
  currentSurahNumber: number,
): NextSurahResolution | null {
  const currentIdx = surahs.findIndex(s => s.surah_number === currentSurahNumber);
  if (currentIdx === -1) return null;

  const currentSurah = surahs[currentIdx];
  const currentAudioKey = getSurahAudioKey(currentSurah);

  if (currentAudioKey !== null) {
    const sameAudioTimed: { surah: SurahItem; sidebarIndex: number; bounds: SurahTimeBounds }[] = [];
    surahs.forEach((surah, sidebarIndex) => {
      // The bounds read every word, so only for surahs of this audio.
      if (getSurahAudioKey(surah) !== currentAudioKey) return;
      const bounds = getSurahTimeBounds(surah);
      if (bounds) sameAudioTimed.push({ surah, sidebarIndex, bounds });
    });

    sameAudioTimed.sort((a, b) => {
      if (a.bounds.start !== b.bounds.start) return a.bounds.start - b.bounds.start;
      if (a.bounds.end !== b.bounds.end) return a.bounds.end - b.bounds.end;
      return a.sidebarIndex - b.sidebarIndex;
    });

    const pos = sameAudioTimed.findIndex(entry => entry.surah.surah_number === currentSurahNumber);
    if (pos !== -1 && pos < sameAudioTimed.length - 1) {
      const next = sameAudioTimed[pos + 1];
      return {
        surah: next.surah,
        sameAudio: true,
        startTime: next.bounds.start,
        bounds: next.bounds,
      };
    }
  }

  for (let i = currentIdx + 1; i < surahs.length; i++) {
    const candidate = surahs[i];
    if (currentAudioKey !== null && getSurahAudioKey(candidate) === currentAudioKey) {
      continue;
    }
    const candidateBounds = getSurahTimeBounds(candidate);
    return {
      surah: candidate,
      sameAudio: false,
      startTime: candidateBounds ? candidateBounds.start : 0,
      bounds: candidateBounds,
    };
  }

  return null;
}

/**
 * Evaluates whether active playback should advance to the next surah on the
 * current tick or EOF event. Guards loop modes, word-range auditioning, and
 * manual scrubs past a surah's end.
 *
 * Called on every animation frame while playing: nothing here may scan the
 * project before the playhead has reached the end of the current surah.
 */
export function evaluateSurahPlaybackAdvance(params: {
  surahs: SurahItem[];
  currentSurahNumber: number | null;
  currentAudioTime: number;
  audioDuration: number;
  loopMode: StudioLoopMode;
  isRangePlaying: boolean;
  playbackStartedAtOrBeforeEnd: boolean;
  isMediaEnded: boolean;
  /** Bounds of the current surah when the caller already has them. */
  currentBounds?: SurahTimeBounds | null;
}): SurahAdvanceDecision {
  const {
    surahs,
    currentSurahNumber,
    currentAudioTime,
    audioDuration,
    loopMode,
    isRangePlaying,
    playbackStartedAtOrBeforeEnd,
    isMediaEnded,
  } = params;

  if (currentSurahNumber === null || isRangePlaying || loopMode !== 'none') {
    return { action: 'none' };
  }

  const currentSurah = surahs.find(s => s.surah_number === currentSurahNumber);
  if (!currentSurah) return { action: 'none' };

  if (isMediaEnded) {
    const next = findNextSurahToPlay(surahs, currentSurahNumber);
    return next ? { action: 'advance', target: next, seamless: false } : { action: 'none' };
  }

  if (!playbackStartedAtOrBeforeEnd) return { action: 'none' };
  const bounds = params.currentBounds === undefined ? getSurahTimeBounds(currentSurah) : params.currentBounds;
  if (!bounds) return { action: 'none' };

  // No rule below can advance before both of these moments.
  const naturalEnd = audioDuration > 0 ? audioDuration - 0.05 : Infinity;
  if (currentAudioTime < Math.min(bounds.end, naturalEnd)) return { action: 'none' };

  const target = findNextSurahToPlay(surahs, currentSurahNumber);
  if (!target) return { action: 'none' };

  if (target.sameAudio) {
    const gap = target.startTime - bounds.end;
    const tailGrace = gap > 0.02
      ? Math.min(SAME_AUDIO_END_GRACE_SECONDS, gap * 0.4)
      : 0;
    const triggerAt = bounds.end + tailGrace;
    if (currentAudioTime < triggerAt) {
      return { action: 'none' };
    }

    const seamless =
      currentAudioTime >= target.startTime - SEAMLESS_GAP_THRESHOLD_SECONDS &&
      currentAudioTime <= target.startTime + 0.5;
    return { action: 'advance', target, seamless };
  }

  // Different audio next: if the active file ends right after the last verse,
  // let EOF (`isMediaEnded`) preserve trailing reverb/fadeout cleanly.
  if (audioDuration > 0 && audioDuration - bounds.end <= NATURAL_EOF_TAIL_WINDOW_SECONDS) {
    if (currentAudioTime >= naturalEnd) {
      return { action: 'advance', target, seamless: false };
    }
    return { action: 'none' };
  }

  if (currentAudioTime >= bounds.end + CROSS_AUDIO_TAIL_GRACE_SECONDS) {
    return { action: 'advance', target, seamless: false };
  }

  return { action: 'none' };
}

/**
 * Computes a comfortable timeline horizontal scroll offset so `time` sits near
 * the left fifth of the viewport with brief pre-roll context (0 when near start).
 */
export function computeTimelineScrollForTime(
  time: number,
  zoomPxPerSec: number,
  viewportWidthPx: number,
): number {
  if (!Number.isFinite(time) || time <= 0) return 0;
  const targetPx = time * Math.max(1, zoomPxPerSec);
  const leadingMargin = Math.max(0, viewportWidthPx * 0.18);
  if (targetPx <= leadingMargin) return 0;
  return Math.max(0, targetPx - leadingMargin);
}

export interface SharedAudioClipSegment {
  surahNumber: number;
  start: number;
  end: number;
}

export interface SharedAudioSplitGroup {
  key: string;
  filePath: string;
  segments: SharedAudioClipSegment[];
}

const SPLIT_PRE_PAD_SECONDS = 0.3;
const SPLIT_POST_PAD_SECONDS = 0.4;
const SPLIT_TAIL_PAD_SECONDS = 0.6;

function roundMs(value: number): number {
  return Math.round(value * 1000) / 1000;
}

/**
 * Finds groups of >=2 timed surahs sharing the exact same underlying audio
 * source across distinct chronological timeline windows so each can be cut
 * into an individual MP3 file without clipping breaths or repeating full audio.
 */
export function planSharedAudioClips(surahs: SurahItem[]): SharedAudioSplitGroup[] {
  const byKey = new Map<string, Array<{ surah: SurahItem; bounds: SurahTimeBounds }>>();

  for (const surah of surahs) {
    const key = getSurahAudioKey(surah);
    const bounds = getSurahTimeBounds(surah);
    if (!key || !bounds) continue;
    const list = byKey.get(key) ?? [];
    list.push({ surah, bounds });
    byKey.set(key, list);
  }

  const groups: SharedAudioSplitGroup[] = [];
  for (const [key, entries] of byKey) {
    if (entries.length < 2) continue;

    const sorted = [...entries].sort((a, b) =>
      a.bounds.start !== b.bounds.start
        ? a.bounds.start - b.bounds.start
        : a.bounds.end - b.bounds.end,
    );
    const first = sorted[0].bounds;
    const last = sorted[sorted.length - 1].bounds;
    if (last.start <= first.start + 0.25 && last.end <= first.end + 0.5) {
      continue;
    }

    const declaredMaxDuration = Math.max(
      0,
      ...entries.map(e => (Number.isFinite(e.surah.audio_duration_seconds) ? (e.surah.audio_duration_seconds as number) : 0)),
    );

    const segments: SharedAudioClipSegment[] = sorted.map((entry, idx) => {
      const { bounds } = entry;
      const prevEnd = idx > 0 ? sorted[idx - 1].bounds.end : 0;
      const nextStart = idx < sorted.length - 1 ? sorted[idx + 1].bounds.start : Infinity;

      let start: number;
      if (idx === 0) {
        start = bounds.start <= 1.5 ? 0 : Math.max(0, roundMs(bounds.start - SPLIT_PRE_PAD_SECONDS));
      } else if (bounds.start >= prevEnd) {
        const midPrev = (prevEnd + bounds.start) / 2;
        start = Math.max(prevEnd, roundMs(Math.max(bounds.start - SPLIT_PRE_PAD_SECONDS, midPrev)));
      } else {
        start = Math.max(0, roundMs(bounds.start - 0.05));
      }

      let end: number;
      if (idx < sorted.length - 1) {
        end = nextStart >= bounds.end
          ? roundMs(Math.min(bounds.end + SPLIT_POST_PAD_SECONDS, (bounds.end + nextStart) / 2))
          : roundMs(bounds.end + 0.05);
      } else if (declaredMaxDuration > bounds.end) {
        end = roundMs(Math.min(declaredMaxDuration, bounds.end + SPLIT_TAIL_PAD_SECONDS));
      } else {
        end = roundMs(bounds.end + SPLIT_TAIL_PAD_SECONDS);
      }

      return {
        surahNumber: entry.surah.surah_number,
        start,
        end: Math.max(roundMs(start + 0.05), end),
      };
    });

    const filePath = sorted.find(e => e.surah.audio_file?.trim())?.surah.audio_file?.trim() ?? '';
    groups.push({ key, filePath, segments });
  }

  return groups;
}

function shiftWord(word: AlignedWord, offset: number): AlignedWord {
  const start = Math.max(0, roundMs(word.start - offset));
  const end = Math.max(start, roundMs(word.end - offset));
  return {
    ...word,
    start,
    end,
    ...(Array.isArray(word.phonemes)
      ? {
          phonemes: word.phonemes.map(p => {
            const pStart = Math.max(0, roundMs(p.start - offset));
            return {
              ...p,
              start: pStart,
              end: Math.max(pStart, roundMs(p.end - offset)),
            };
          }),
        }
      : {}),
    ...(Array.isArray(word.letters)
      ? {
          letters: word.letters.map(([idx, lStartRaw, lEndRaw]) => {
            const lStart = Math.max(0, roundMs(lStartRaw - offset));
            return [idx, lStart, Math.max(lStart, roundMs(lEndRaw - offset))];
          }),
        }
      : {}),
  };
}

/**
 * Re-bases a surah's timings (and slices its stored peaks if present) from a
 * multi-surah timeline offset `[clipStart, clipEnd]` to `[0, duration]`.
 */
export function shiftSurahTimingsForClip(
  surah: SurahItem,
  clipStart: number,
  clipEnd: number,
  nextAudio?: {
    audio_file?: string;
    audio_url?: string;
    duration_seconds?: number;
  },
): SurahItem {
  const offset = Math.max(0, clipStart);
  const clipDuration = roundMs(
    Math.max(0.05, nextAudio?.duration_seconds ?? (clipEnd - offset)),
  );
  const oldDuration = surah.audio_duration_seconds;

  let nextPeaks = surah.peaks;
  // The first clip starts at 0 but still ends before the shared recording does.
  if (Array.isArray(surah.peaks) && surah.peaks.length >= 2 && oldDuration && oldDuration > 0
    && (offset > 0 || clipEnd < oldDuration)) {
    const startIdx = Math.max(0, Math.floor((offset / oldDuration) * surah.peaks.length));
    const endIdx = Math.min(surah.peaks.length, Math.ceil((clipEnd / oldDuration) * surah.peaks.length));
    const sliced = surah.peaks.slice(startIdx, endIdx);
    nextPeaks = sliced.length >= 2 ? sliced : undefined;
  }

  const shiftedIntro = surah.intro
    ? {
        ...surah.intro,
        start: Math.max(0, roundMs(surah.intro.start - offset)),
        end: Math.max(0, roundMs(surah.intro.end - offset)),
        ...(Array.isArray(surah.intro.words)
          ? { words: surah.intro.words.map(w => shiftWord(w, offset)) }
          : {}),
      }
    : undefined;

  const shiftedAyahs = (surah.ayahs || []).map(ayah => {
    const aStart = Math.max(0, roundMs(ayah.start - offset));
    const aEnd = Math.max(aStart, roundMs(ayah.end - offset));
    return {
      ...ayah,
      start: aStart,
      end: aEnd,
      segments: (ayah.segments || []).map(seg => {
        const sStart = Math.max(0, roundMs(seg.start - offset));
        const sEnd = Math.max(sStart, roundMs(seg.end - offset));
        return {
          ...seg,
          start: sStart,
          end: sEnd,
          words: (seg.words || []).map(w => shiftWord(w, offset)),
        };
      }),
    };
  });

  const out: SurahItem = {
    ...surah,
    ...(shiftedIntro ? { intro: shiftedIntro } : {}),
    ayahs: shiftedAyahs,
    audio_duration_seconds: clipDuration,
    peaks: nextPeaks,
  };

  if (nextAudio?.audio_file) {
    out.audio_file = nextAudio.audio_file;
    out.audio_url = nextAudio.audio_url;
    delete out.audio_embedded;
    delete out.waveform_url;
  } else if (nextAudio?.audio_url) {
    out.audio_url = nextAudio.audio_url;
  }

  return out;
}
