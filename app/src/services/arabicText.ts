import type { LetterTimingTuple } from '../types/aligner';

export interface WordLetterSpan {
  /** Display-cleaned slice of the Uthmani word (preserves connecting ligatures when joined in inline spans). */
  text: string;
  /** Display label for standalone chip rendering (adds tatweel before bare combining marks). */
  chipLabel: string;
  /** 0-based char index where this slice begins in the raw `word` string. */
  charIndex: number;
  start: number | null;
  end: number | null;
}

/**
 * Quran text reaches the studio from several sources (Uthmani exports, IndoPak
 * spelling, aligner output). Some of them use codepoints the bundled Amiri Quran
 * fonts do not contain:
 *
 *  - private-use marks (U+E000–U+F8FF) used by IndoPak/Quran-com texts,
 *  - Arabic Extended-A marks (U+08F1, U+08F2) the Amiri Quran font has no glyph for,
 *  - Arabic presentation forms (U+FE8D/FE8E …) and zero-width spaces that
 *    break joining,
 *  - structural markers such as rub-el-hizb (U+06DE), which the font draws as a
 *    floating circle inside a word.
 *
 * The browser paints anything without a glyph as a box or a fallback symbol,
 * which is what "letters appear as symbols" was. This maps what can be mapped
 * to standard Unicode and drops decorative private-use marks that no font can
 * draw, so every visible character is a real Arabic letter or mark.
 */

/** Anything that needs cleaning: PUA, Extended-A open marks, ZWSP, joiner, presentation forms. */
/**
 * Structural markers that the font draws as standalone decorations:
 * U+06DD end-of-ayah (a bare rosette until digits are laid inside it),
 * U+06DE rub-el-hizb (the circle with dots that appeared between words),
 * U+06E9 place of sajdah, U+25CC the "missing base letter" dotted circle.
 * They are not letters and belong to the page layout, not to a word.
 */
const NEEDS_CLEANING = /[\uE000-\uF8FF\u08F1\u08F2\u200B\u2060\uFDF2\uFDFA\uFE8D\uFE8E\u06DD\u06DE\u06E9\u25CC]/;

const MAP: Record<string, string> = {
  // Arabic Extended-A "open" vowel marks → their standard counterparts.
  '\u08F1': '\u0650', // open kasratan → kasra
  '\u08F2': '\u064B', // open fathatan → fathatan
  // Isolated/final alef presentation form → alef.
  '\uFE8D': '\u0627',
  '\uFE8E': '\u0627',
  // Ligature presentation forms the bundled font has no glyph for.
  '\uFDF2': '\u0627\u0644\u0644\u0647', // ﷲ → الله
  '\uFDFA': '\u0635\u0644\u0649 \u0627\u0644\u0644\u0647 \u0639\u0644\u064a\u0647 \u0648\u0633\u0644\u0645', // ﷺ
};

const CLEAN_PATTERN = /[\uE000-\uF8FF\u08F1\u08F2\u200B\u2060\uFDF2\uFDFA\uFE8D\uFE8E\u06DD\u06DE\u06E9\u25CC]/g;
const cache = new Map<string, string>();
const CACHE_LIMIT = 20000;

/**
 * Phoneme labels are the aligner's own tokens (data/onnx/tokens.txt): Arabic
 * letters plus its phonetic markers — U+06FE ۾ (qalqala / nasal marker),
 * U+0615 ؙ (ghunna), U+06E5/U+06E6 ۥ ۦ (elongation), U+0687 ڇ, U+06DC ۜ,
 * U+06EA ۪. They are real characters of that alphabet and must be shown as
 * they are; only the structural page markers are removed.
 *
 * A token made only of combining marks has no base letter, so the shaper draws
 * its dotted-circle placeholder; tatweel gives it a base to sit on.
 */
export function formatPhonemeLabel(text: string): string {
  if (!text) return '';
  const cleaned = toDisplayArabic(text);
  if (!cleaned) return '';
  if (/^\p{M}/u.test(cleaned)) return `\u0640${cleaned}`;
  return cleaned;
}

export function toDisplayArabic(text: string): string {
  if (!text || !NEEDS_CLEANING.test(text)) return text;

  const cached = cache.get(text);
  if (cached !== undefined) return cached;

  const cleaned = text.replace(CLEAN_PATTERN, ch => MAP[ch] ?? '');
  if (cache.size >= CACHE_LIMIT) cache.clear();
  cache.set(text, cleaned);
  return cleaned;
}

const COMBINING_MARK_RE = /\p{M}/u;

/** Validates one `[charIndex, start, end]` entry before it is trusted. */
function isTimingTuple(entry: unknown): entry is LetterTimingTuple {
  if (!Array.isArray(entry) || entry.length < 3) return false;
  const [index, start, end] = entry as unknown[];
  return (
    typeof index === 'number' &&
    Number.isInteger(index) &&
    index >= 0 &&
    typeof start === 'number' &&
    Number.isFinite(start) &&
    start >= 0 &&
    typeof end === 'number' &&
    Number.isFinite(end) &&
    end > start
  );
}

/**
 * Returns the Uthmani letter whose time span contains `time`, or `null` during
 * an untimed gap. At a shared boundary the later-starting letter wins so the
 * karaoke moves forward instead of sticking to the previous letter.
 */
export function activeLetterTiming(
  letters: ReadonlyArray<LetterTimingTuple> | undefined,
  time: number,
): LetterTimingTuple | null {
  if (!Array.isArray(letters) || !Number.isFinite(time)) return null;
  let active: LetterTimingTuple | null = null;
  for (const entry of letters) {
    if (!isTimingTuple(entry)) continue;
    const [, start, end] = entry;
    if (time < start || time > end) continue;
    if (!active || start >= active[1]) active = entry;
  }
  return active;
}

/** Cheap presence check used to enable the display toggle without building spans. */
export function hasTimedLetterTimings(
  letters: ReadonlyArray<LetterTimingTuple> | undefined,
): boolean {
  return Array.isArray(letters) && letters.some(isTimingTuple);
}

/**
 * Partitions an Uthmani word into connected display slices aligned with sparse
 * `[charIndex, start, end]` letter timings. Keeps combining tashkeel marks
 * attached to their base letter unless a combining mark itself (e.g. U+0670
 * dagger alef) carries an independent timing entry.
 */
export function buildWordLetterSpans(
  rawWord: string,
  letters?: ReadonlyArray<LetterTimingTuple>,
): WordLetterSpan[] {
  if (!rawWord) return [];

  const timedByIdx = new Map<number, LetterTimingTuple>();
  if (Array.isArray(letters)) {
    for (const entry of letters) {
      if (!Array.isArray(entry) || entry.length < 3) continue;
      const [idx, start, end] = entry;
      if (
        Number.isInteger(idx) &&
        idx >= 0 &&
        idx < rawWord.length &&
        Number.isFinite(start) &&
        Number.isFinite(end) &&
        start >= 0 &&
        end > start &&
        !timedByIdx.has(idx)
      ) {
        timedByIdx.set(idx, [idx, start, end]);
      }
    }
  }

  const spans: WordLetterSpan[] = [];
  let spanStart = 0;

  const pushSlice = (startIdx: number, endIdx: number) => {
    const rawSlice = rawWord.slice(startIdx, endIdx);
    const timing = timedByIdx.get(startIdx);
    const text = toDisplayArabic(rawSlice);
    if (!text && !timing) return;
    spans.push({
      text: text || formatPhonemeLabel(rawSlice),
      chipLabel: formatPhonemeLabel(rawSlice) || text,
      charIndex: startIdx,
      start: timing ? timing[1] : null,
      end: timing ? timing[2] : null,
    });
  };

  for (let i = 1; i < rawWord.length; i++) {
    if (timedByIdx.has(i) || !COMBINING_MARK_RE.test(rawWord[i])) {
      pushSlice(spanStart, i);
      spanStart = i;
    }
  }
  pushSlice(spanStart, rawWord.length);
  return spans;
}

export interface TimedLetterChip {
  text: string;
  chipLabel: string;
  charIndex: number;
  start: number;
  end: number;
}

/** Returns only the timed Uthmani letter spans for chip/timeline strips. */
export function getTimedLetterChips(
  rawWord: string,
  letters?: ReadonlyArray<LetterTimingTuple>,
): TimedLetterChip[] {
  if (!rawWord || !Array.isArray(letters) || letters.length === 0) return [];
  return buildWordLetterSpans(rawWord, letters).filter(
    (span): span is TimedLetterChip => span.start !== null && span.end !== null,
  );
}
