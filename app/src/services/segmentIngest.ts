import type {
  SurahItem,
  SurahIntro,
  AyahItem,
  AyahSegment,
  AlignedWord,
  PhonemeItem,
  LetterTimingTuple,
  SurahStatus,
} from '../types/aligner';
import { QURAN_SURAHS } from '../data/quranMetadata';
import { resolveAudioSourceUrl } from './api';
import { numberOr, secondsOf } from './jsonGuards';
import { isMinimalTimingsDocument, minimalTimingsToCanonical } from './minimalTiming';

/**
 * Timings ingest.
 *
 * One contract, one code path:
 *   { surah, ayahs: [...] }                     single surah
 *   { surahs: [{ surah, ayahs: [...] }] }       one or more surahs
 *
 * Words are structured (word/text, location or w, start/end in seconds) and may
 * carry phonemes. In `strict` mode (user-supplied JSON) anything ambiguous is
 * rejected. In normal mode (the aligner's own output) a malformed word or
 * segment is repaired from explicit data or skipped with a warning, so a single
 * odd word can never drop an entire aligned surah from the timeline.
 *
 * Nothing here reads file names, detects units, or invents word text.
 */

export interface IngestOptions {
  strict?: boolean;
}

export interface IngestResult {
  surahs: SurahItem[];
  firstAddedSurahNum: number | null;
  warnings: string[];
}

type Raw = Record<string, unknown>;

interface Context {
  strict: boolean;
  warnings: string[];
}

const VALID_STATUSES: SurahStatus[] = ['verified', 'needs_review', 'aligned', 'unaligned'];
const MIN_WORD_DURATION = 0.02;
/** Timings are written in 10 ms steps and audio length is probed in whole ms, so a correct last word may end slightly later. */
const DURATION_TOLERANCE_SECONDS = 0.02;

function isObject(value: unknown): value is Raw {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function objectAt(value: unknown, label: string): Raw {
  if (!isObject(value)) throw new Error(`${label} must be a JSON object.`);
  return value;
}

function arrayAt(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array.`);
  return value;
}

function textOf(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function round(value: number): number {
  return Number(value.toFixed(3));
}

/** Throws in strict mode; in normal mode records a warning and lets the caller fall back. */
function repair(ctx: Context, label: string, message: string): void {
  const full = `${label}: ${message}`;
  if (ctx.strict) throw new Error(full);
  ctx.warnings.push(full);
}

function parsePhonemes(value: unknown, label: string, ctx: Context): PhonemeItem[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    // Phonemes are karaoke decoration, never timing truth: a malformed list
    // must not reject an otherwise perfectly aligned surah.
    ctx.warnings.push(`${label}: phonemes must be an array — ignored.`);
    return [];
  }
  const out: PhonemeItem[] = [];
  value.forEach((raw, index) => {
    const itemLabel = `${label}[${index}]`;
    if (!isObject(raw)) {
      ctx.warnings.push(`${itemLabel}: phoneme must be an object — skipped.`);
      return;
    }
    const phoneme = textOf(raw.phoneme);
    const start = numberOr(raw.start);
    const end = numberOr(raw.end);
    if (!phoneme || start === undefined || end === undefined || end <= start || start < 0) {
      ctx.warnings.push(`${itemLabel}: phoneme needs text and start < end in seconds — skipped.`);
      return;
    }
    out.push({ phoneme, start: round(start), end: round(end) });
  });
  return out;
}

function parseLetters(
  value: unknown,
  label: string,
  ctx: Context,
  wordLength: number,
): LetterTimingTuple[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    ctx.warnings.push(`${label}: letters must be an array — ignored.`);
    return [];
  }
  const out: LetterTimingTuple[] = [];
  value.forEach((raw, index) => {
    const itemLabel = `${label}[${index}]`;
    if (!Array.isArray(raw) || raw.length < 3) {
      ctx.warnings.push(`${itemLabel}: letter entry must be [index, start, end] — skipped.`);
      return;
    }
    const idx = numberOr(raw[0]);
    const start = numberOr(raw[1]);
    const end = numberOr(raw[2]);
    if (
      idx === undefined ||
      !Number.isInteger(idx) ||
      idx < 0 ||
      idx >= wordLength ||
      start === undefined ||
      end === undefined ||
      end <= start ||
      start < 0
    ) {
      ctx.warnings.push(`${itemLabel}: letter needs valid index < ${wordLength} and start < end in seconds — skipped.`);
      return;
    }
    out.push([idx, round(start), round(end)]);
  });
  return out;
}

function positionOf(raw: Raw, index: number, label: string, ctx: Context): number {
  const location = textOf(raw.location);
  let position: number | undefined;
  if (location) {
    const match = /^(\d+|intro):(\d+):(\d+)$/.exec(location);
    if (match) position = Number(match[3]);
  }
  if (position === undefined) position = numberOr(raw.w) ?? numberOr(raw.word_index);
  if (position === undefined || !Number.isInteger(position) || position < 1) {
    if (ctx.strict) {
      throw new Error(`${label}: an explicit "location" or "w" is required.`);
    }
    position = index + 1;
    ctx.warnings.push(`${label}: no explicit word position — used array order (${position}).`);
  }
  return position;
}

function parseWord(
  value: unknown,
  ctx: Context,
  surah: number,
  ayah: number,
  index: number,
  fallbackStart: number,
): AlignedWord | null {
  const label = `Surah ${surah} ayah ${ayah} word ${index + 1}`;
  if (!isObject(value)) {
    repair(ctx, label, 'word must be a JSON object — skipped.');
    return null;
  }

  const wordText = textOf(value.word) ?? textOf(value.text);
  if (!wordText) {
    repair(ctx, label, 'word has no text — skipped.');
    return null;
  }

  const position = positionOf(value, index, label, ctx);

  let start = secondsOf(value, 'start');
  let end = secondsOf(value, 'end');
  if (start === undefined) {
    repair(ctx, label, 'missing "start" — continued from the previous word.');
    start = fallbackStart;
  }
  if (start < 0) {
    repair(ctx, label, 'negative "start" — clamped to 0.');
    start = 0;
  }
  if (end === undefined) {
    repair(ctx, label, 'missing "end" — using a minimal duration.');
    end = start + MIN_WORD_DURATION;
  }
  if (end <= start) {
    if (ctx.strict) {
      throw new Error(`${label}: "end" must be greater than "start", both in seconds.`);
    }
    ctx.warnings.push(`${label}: "end" was not after "start" — using a minimal duration.`);
    end = start + MIN_WORD_DURATION;
  }

  const score = numberOr(value.score);
  if (score !== undefined && (score < 0 || score > 1)) {
    // Confidence score is metadata; only the timings decide the import.
    ctx.warnings.push(`${label}: score must be between 0 and 1 — ignored.`);
  }

  const word: AlignedWord = {
    word: wordText,
    location: `${surah}:${ayah}:${position}`,
    start: round(start),
    end: round(end),
    // Preserve review/editing provenance when a rich canonical document is
    // re-imported. Older aligner documents simply omit these booleans.
    is_edited: value.is_edited === true,
    is_repetition: value.is_repetition === true,
  };
  if (value.is_verified === true) word.is_verified = true;
  if (value.is_phantom === true) word.is_phantom = true;
  const rawLocation = textOf(value.location);
  if (typeof value.ref === 'string' && value.ref.trim()) {
    word.ref = value.ref.trim();
  } else if (rawLocation && /^intro:\d+:\d+$/.test(rawLocation)) {
    word.ref = rawLocation;
  }
  if (score !== undefined && score >= 0 && score <= 1) word.score = score;
  const phonemes = parsePhonemes(value.phonemes, `${label} phonemes`, ctx);
  if (phonemes.length > 0) word.phonemes = phonemes;
  const letters = parseLetters(value.letters, `${label} letters`, ctx, wordText.length);
  if (letters.length > 0) word.letters = letters;
  return word;
}

function parseWords(
  list: unknown[],
  ctx: Context,
  surah: number,
  ayah: number,
  fallbackStart: number,
): AlignedWord[] {
  const words: AlignedWord[] = [];
  let cursor = fallbackStart;
  list.forEach((raw, index) => {
    const word = parseWord(raw, ctx, surah, ayah, index, cursor);
    if (word) {
      words.push(word);
      cursor = word.end;
    }
  });
  return words;
}

/** Segment/ayah bounds come from explicit fields when valid, otherwise from their words. */
function boundsOf(
  raw: Raw,
  words: AlignedWord[],
  label: string,
  ctx: Context,
  strictFlag: boolean,
): { start: number; end: number } {
  const explicitStart = numberOr(raw.start) ?? numberOr(raw.time_from);
  const explicitEnd = numberOr(raw.end) ?? numberOr(raw.time_to);
  let start = explicitStart ?? words[0]?.start;
  let end = explicitEnd ?? words[words.length - 1]?.end;

  if (start === undefined || end === undefined) {
    if (strictFlag) throw new Error(`${label}: explicit "start" and "end" are required.`);
    start = start ?? 0;
    end = end ?? start + MIN_WORD_DURATION;
  }
  if (start < 0) {
    repair(ctx, label, 'negative "start" — clamped to 0.');
    start = 0;
  }
  if (end <= start) {
    if (strictFlag) throw new Error(`${label}: "end" must be greater than "start".`);
    ctx.warnings.push(`${label}: "end" was not after "start" — using the word bounds.`);
    end = Math.max(words[words.length - 1]?.end ?? start + MIN_WORD_DURATION, start + MIN_WORD_DURATION);
  }
  return { start: round(start), end: round(end) };
}

function segmentNumber(raw: Raw, index: number): number {
  const value = numberOr(raw.segment) ?? numberOr(raw.phrase);
  return value !== undefined && Number.isInteger(value) && value >= 1 ? value : index + 1;
}

function parseAyah(value: unknown, ctx: Context, surah: number, index: number): AyahItem | null {
  const label = `Surah ${surah} ayah #${index + 1}`;
  if (!isObject(value)) {
    repair(ctx, label, 'ayah must be a JSON object — skipped.');
    return null;
  }

  let ayah = numberOr(value.ayah);
  if (ayah === undefined || !Number.isInteger(ayah) || ayah < 1) {
    if (ctx.strict) throw new Error(`${label}: "ayah" must be an integer of 1 or greater.`);
    ayah = index + 1;
    ctx.warnings.push(`${label}: no valid "ayah" number — used position ${ayah}.`);
  }

  const flatWordsRaw = Array.isArray(value.words) ? value.words : undefined;
  const segmentBlocks = Array.isArray(value.segments) ? value.segments : undefined;
  const phraseBlocks = Array.isArray(value.phrases) ? value.phrases : undefined;

  let segments: AyahSegment[] = [];

  if (segmentBlocks) {
    const baseStart = numberOr(value.start) ?? 0;
    segments = segmentBlocks
      .map((rawSeg, segIndex): AyahSegment | null => {
        const segLabel = `Surah ${surah} ayah ${ayah} segment ${segIndex + 1}`;
        if (!isObject(rawSeg)) {
          repair(ctx, segLabel, 'segment must be a JSON object — skipped.');
          return null;
        }
        const wordsRaw = Array.isArray(rawSeg.words) ? rawSeg.words : [];
        if (wordsRaw.length === 0) {
          repair(ctx, segLabel, 'segment has no words — skipped.');
          return null;
        }
        const words = parseWords(wordsRaw, ctx, surah, ayah, baseStart);
        if (words.length === 0) {
          repair(ctx, segLabel, 'segment has no usable words — skipped.');
          return null;
        }
        const bounds = boundsOf(rawSeg, words, segLabel, ctx, false);
        return {
          segment: segmentNumber(rawSeg, segIndex),
          start: bounds.start,
          end: Math.max(bounds.end, words[words.length - 1].end),
          transcribed_text:
            textOf(rawSeg.transcribed_text) ?? textOf(rawSeg.text) ?? words.map(w => w.word).join(' '),
          is_repetition: rawSeg.is_repetition === true,
          words,
        };
      })
      .filter((segment): segment is AyahSegment => segment !== null);
  } else if (flatWordsRaw) {
    const words = parseWords(flatWordsRaw, ctx, surah, ayah, numberOr(value.start) ?? 0);
    if (words.length === 0) {
      repair(ctx, label, 'ayah has no usable words — skipped.');
      return null;
    }

    if (phraseBlocks) {
      segments = phraseBlocks
        .map((rawPhrase, phraseIndex): AyahSegment | null => {
          const phraseLabel = `Surah ${surah} ayah ${ayah} phrase ${phraseIndex + 1}`;
          if (!isObject(rawPhrase)) {
            repair(ctx, phraseLabel, 'phrase must be a JSON object — skipped.');
            return null;
          }
          const start = numberOr(rawPhrase.start);
          const end = numberOr(rawPhrase.end);
          if (start === undefined || end === undefined || end <= start) {
            repair(ctx, phraseLabel, 'phrase needs start < end in seconds — skipped.');
            return null;
          }
          const phraseWords = words.filter(w => w.start >= start - 0.001 && w.end <= end + 0.001);
          if (phraseWords.length === 0) {
            repair(ctx, phraseLabel, 'no word falls inside the phrase bounds — skipped.');
            return null;
          }
          return {
            segment: segmentNumber(rawPhrase, phraseIndex),
            start: round(start),
            end: round(end),
            transcribed_text: phraseWords.map(w => w.word).join(' '),
            is_repetition: rawPhrase.is_repetition === true,
            words: phraseWords,
          };
        })
        .filter((segment): segment is AyahSegment => segment !== null);
    }

    if (segments.length === 0) {
      segments = [{
        segment: 1,
        start: words[0].start,
        end: words[words.length - 1].end,
        transcribed_text: words.map(w => w.word).join(' '),
        words,
      }];
    }
  }

  if (segments.length === 0) {
    repair(ctx, label, 'ayah has neither segments nor words — skipped.');
    return null;
  }

  const allWords = segments.flatMap(segment => segment.words);
  const ayahItem: AyahItem = {
    ayah,
    start: round(Math.min(...allWords.map(w => w.start))),
    end: round(Math.max(...allWords.map(w => w.end))),
    segments,
  };
  if (typeof value.matched_ref === 'string') ayahItem.matched_ref = value.matched_ref;
  if (Array.isArray(value.repeated_ranges)) ayahItem.repeated_ranges = value.repeated_ranges as string[];
  if (Array.isArray(value.repeated_text)) ayahItem.repeated_text = value.repeated_text as string[];
  if (typeof value.is_repetition === 'boolean') ayahItem.is_repetition = value.is_repetition;
  return ayahItem;
}

function parseIntro(value: unknown, ctx: Context, surah: number): SurahIntro | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isObject(value)) {
    repair(ctx, `Surah ${surah} intro`, 'intro must be a JSON object — ignored.');
    return undefined;
  }

  const label = `Surah ${surah} intro`;
  const wordsRaw = Array.isArray(value.words) ? value.words : [];
  const explicitStart = numberOr(value.start);
  const words = wordsRaw.length > 0
    ? parseWords(wordsRaw, ctx, surah, 0, explicitStart ?? 0)
    : [];

  if (words.length === 0 && explicitStart === undefined) {
    repair(ctx, label, 'intro has neither words nor explicit bounds — ignored.');
    return undefined;
  }

  const bounds = boundsOf(value, words, label, ctx, false);
  const text = textOf(value.text) ?? textOf(value.transcribed_text) ?? words.map(w => w.word).join(' ');
  return {
    text,
    start: bounds.start,
    end: bounds.end,
    ...(words.length > 0 ? { words } : {}),
  };
}

function parseStatus(value: unknown, label: string, ctx: Context): SurahStatus {
  if (value === undefined) return 'needs_review';
  const status = VALID_STATUSES.find(candidate => candidate === value);
  if (status) return status;
  repair(ctx, label, 'unrecognized status — using needs_review.');
  return 'needs_review';
}

/** Optional waveform peaks: useful for fast, streaming playback, never a reason to reject timings. */
function parseWaveformPeaks(value: unknown): number[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  if (value.some(item => typeof item !== 'number' || !Number.isFinite(item))) return undefined;
  return value as number[];
}

function mergeSurahIntros(intros: (SurahIntro | undefined)[]): SurahIntro | undefined {
  const valid = intros.filter((entry): entry is SurahIntro => entry !== undefined);
  if (valid.length === 0) return undefined;
  if (valid.length === 1) return valid[0];

  const words = valid
    .flatMap(entry => entry.words ?? [])
    .sort((a, b) => a.start - b.start);
  const start = words.length > 0
    ? round(Math.min(...words.map(w => w.start)))
    : round(Math.min(...valid.map(entry => entry.start)));
  const end = words.length > 0
    ? round(Math.max(...words.map(w => w.end)))
    : round(Math.max(...valid.map(entry => entry.end)));
  const text = words.length > 0
    ? words.map(w => w.word).join(' ')
    : valid.map(entry => entry.text).filter(Boolean).join(' ');

  return {
    text,
    start,
    end: Math.max(end, start),
    ...(words.length > 0 ? { words } : {}),
  };
}

function mergeDuplicateSurahBlocks(existing: SurahItem, incoming: SurahItem): SurahItem {
  const ayahMap = new Map<number, AyahItem>();
  for (const ayah of [...existing.ayahs, ...incoming.ayahs]) {
    const prev = ayahMap.get(ayah.ayah);
    if (!prev) {
      ayahMap.set(ayah.ayah, ayah);
      continue;
    }
    const mergedSegments = [...prev.segments, ...ayah.segments]
      .sort((a, b) => a.start - b.start)
      .map((seg, idx) => ({
        ...seg,
        segment: idx + 1,
        is_repetition: idx > 0 || seg.is_repetition === true,
      }));
    const allWords = mergedSegments.flatMap(seg => seg.words);
    ayahMap.set(ayah.ayah, {
      ...prev,
      start: allWords.length > 0 ? round(Math.min(...allWords.map(w => w.start))) : round(Math.min(prev.start, ayah.start)),
      end: allWords.length > 0 ? round(Math.max(...allWords.map(w => w.end))) : round(Math.max(prev.end, ayah.end)),
      segments: mergedSegments,
    });
  }

  const mergedAyahs = Array.from(ayahMap.values()).sort((a, b) => a.ayah - b.ayah);
  const mergedIntro = mergeSurahIntros([existing.intro, incoming.intro]);
  const maxDuration = Math.max(existing.audio_duration_seconds ?? 0, incoming.audio_duration_seconds ?? 0);

  return {
    ...existing,
    ...(mergedIntro ? { intro: mergedIntro } : {}),
    ...(maxDuration > 0 ? { audio_duration_seconds: round(maxDuration) } : {}),
    ayahs: mergedAyahs,
  };
}

function parseSurahBlock(value: unknown, ctx: Context, index: number): SurahItem | null {
  const label = `Surah block #${index + 1}`;
  const block = objectAt(value, label);
  const surahValue = numberOr(block.surah) ?? numberOr(block.surah_number);
  const surah = surahValue;
  if (surah === undefined || !Number.isInteger(surah) || surah < 1 || surah > 114) {
    throw new Error(`${label}: "surah" must be a number between 1 and 114.`);
  }
  const meta = QURAN_SURAHS.find(item => item.surah_number === surah)!;

  const rawAyahs = arrayAt(block.ayahs, `${label}.ayahs`);
  const ayahs = rawAyahs
    .map((rawAyah, ayahIndex) => parseAyah(rawAyah, ctx, surah, ayahIndex))
    .filter((ayah): ayah is AyahItem => ayah !== null);

  if (ayahs.length === 0) {
    // One empty surah must not drop the other surahs of the same recording.
    repair(ctx, label, `Surah ${surah} has no usable word timings.`);
    return null;
  }

  const introList = Array.isArray(block.intros) && block.intros.length > 0
    ? block.intros.map(item => parseIntro(item, ctx, surah))
    : [parseIntro(block.intro, ctx, surah)];
  const intro = mergeSurahIntros(introList) ?? parseIntro(block.intro, ctx, surah);
  const peaks = parseWaveformPeaks(block.peaks);
  const declaredDuration = numberOr(block.duration) ?? numberOr(block.audio_duration_seconds);

  return {
    surah_number: surah,
    surah_name_arabic: meta.surah_name_arabic,
    surah_name_english: meta.surah_name_english,
    status: parseStatus(block.status, `${label}.status`, ctx),
    ...(declaredDuration !== undefined && declaredDuration > 0
      ? { audio_duration_seconds: declaredDuration }
      : {}),
    ...(peaks ? { peaks } : {}),
    ...(intro ? { intro } : {}),
    ayahs,
  };
}

export function parseCanonicalSurahs(
  canonicalOutput: unknown,
  audioPath?: string,
  audioUrl?: string,
  expectedAudioDurationSeconds?: number,
  options: IngestOptions = {},
): IngestResult {
  const ctx: Context = { strict: options.strict ?? true, warnings: [] };
  // Minimal production documents omit word text and use compact arrays. Hydrate
  // them back to the canonical shape so every importer keeps one parser.
  const hydrated = isMinimalTimingsDocument(canonicalOutput)
    ? minimalTimingsToCanonical(canonicalOutput)
    : canonicalOutput;
  const root = objectAt(hydrated, 'Timings JSON');

  const blocks: unknown[] = Array.isArray(root.surahs)
    ? root.surahs
    : Array.isArray(root.ayahs)
      ? [root]
      : [];
  if (blocks.length === 0) {
    throw new Error('Timings JSON must be { "surah": n, "ayahs": [...] } or { "surahs": [...] }.');
  }

  const rawParsed = blocks
    .map((block, index) => parseSurahBlock(block, ctx, index))
    .filter((surah): surah is SurahItem => surah !== null);
  if (rawParsed.length === 0) throw new Error(ctx.warnings[ctx.warnings.length - 1]);

  const bySurah = new Map<number, SurahItem>();
  for (const item of rawParsed) {
    const existing = bySurah.get(item.surah_number);
    bySurah.set(
      item.surah_number,
      existing ? mergeDuplicateSurahBlocks(existing, item) : item,
    );
  }
  const parsed = Array.from(bySurah.values());

  if (expectedAudioDurationSeconds !== undefined) {
    const duration = numberOr(expectedAudioDurationSeconds);
    if (duration === undefined || duration <= 0) throw new Error('Audio duration must be greater than zero.');
    for (const surah of parsed) {
      const end = Math.max(
        ...surah.ayahs.map(ayah => ayah.end),
        ...(surah.intro ? [surah.intro.end] : []),
      );
      if (end > duration + DURATION_TOLERANCE_SECONDS) {
        const message = `Surah ${surah.surah_number} ends at ${end.toFixed(3)}s, after the paired audio ends at ` +
          `${duration.toFixed(3)}s. Check the audio/JSON pairing.`;
        if (ctx.strict) throw new Error(message);
        ctx.warnings.push(message);
      }
    }
  }

  let effectiveUrl: string | undefined;
  try {
    effectiveUrl = resolveAudioSourceUrl({ audio_file: audioPath, audio_url: audioUrl }) || undefined;
  } catch (error) {
    // Audio attachment must never block importing timings.
    ctx.warnings.push(error instanceof Error ? error.message : String(error));
  }
  const surahs: SurahItem[] = parsed.map(surah => {
    const end = Math.max(
      ...surah.ayahs.map(ayah => ayah.end),
      ...(surah.intro ? [surah.intro.end] : []),
    );
    const declared = surah.audio_duration_seconds;
    return {
      ...surah,
      audio_file: audioPath,
      audio_url: effectiveUrl,
      audio_duration_seconds: declared !== undefined && declared > 0 ? round(declared) : round(end),
    };
  });

  return { surahs, firstAddedSurahNum: surahs[0].surah_number, warnings: ctx.warnings };
}
