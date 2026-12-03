/**
 * Deterministic, read-only Revise auditor grounded in `src/matching/phonetics.py`
 * and `data/ordered_quran_phonemes.json`.
 *
 * Emits only:
 * - `missing_word`
 * - `phoneme_mismatch` (exact weighted phonetic edit distance against word `ref`
 *   or canonical `ordered_quran_phonemes.json`)
 * - `phoneme_gap` (internal silence gap between phonemes of a word)
 * - `extra_segment` (spurious segment ending before surah intro)
 */

import type { AlignedWord, AyahItem, AyahSegment, ConfidenceIssue, IssueType, SurahItem } from '../types/aligner';
import { Quran } from './Quran';
import { weightedPhonemeCount } from './holdDetection';
import { round } from './jsonGuards';

/** Revise issue codes. Missing words are always first. */
export type ReviseIssueType = IssueType;

/** Minimum weighted phonetic distance before flagging a word mismatch. */
export const PHONEME_MISMATCH_MIN_COST = 2.0;

/** Minimum normalized phonetic error ratio (`distance / effectiveRefLength`). */
export const PHONEME_MISMATCH_MIN_RATIO = 0.35;

/** A silence gap between two phonemes inside one word is an aligner fault. */
export const PHONEME_GAP_SECONDS = 0.35;

/** Revise priority order. No type is automatically applied. */
export const ISSUE_PRIORITY: Readonly<Record<IssueType, number>> = {
  missing_word: 0,
  phoneme_mismatch: 1,
  phoneme_gap: 2,
  extra_segment: 3,
};

/** Canonical phonetic reference map: `"surah:ayah"` -> list of word phoneme strings. */
export type CanonicalPhonemeMap = Readonly<Record<string, readonly string[]>>;

let canonicalPhonemeMap: CanonicalPhonemeMap | null = null;
let canonicalPhonemePromise: Promise<CanonicalPhonemeMap | null> | null = null;

export function setCanonicalPhonemeMap(map: CanonicalPhonemeMap | null): void {
  canonicalPhonemeMap = map;
}

export function hasCanonicalPhonemeMap(): boolean {
  return canonicalPhonemeMap !== null;
}

export function getCanonicalWordPhoneme(surahNumber: number, ayahNumber: number, wordIndex1Based: number): string | null {
  if (!canonicalPhonemeMap || wordIndex1Based < 1) return null;
  const list = canonicalPhonemeMap[`${surahNumber}:${ayahNumber}`];
  if (!list || wordIndex1Based > list.length) return null;
  const entry = list[wordIndex1Based - 1];
  return typeof entry === 'string' && entry.length > 0 ? entry : null;
}

export async function loadCanonicalPhonemes(baseUrl = '/quran/ordered_quran_phonemes.json'): Promise<CanonicalPhonemeMap | null> {
  if (canonicalPhonemeMap) return canonicalPhonemeMap;
  if (canonicalPhonemePromise) return canonicalPhonemePromise;
  if (typeof fetch !== 'function') return null;

  canonicalPhonemePromise = (async () => {
    try {
      const resp = await fetch(baseUrl);
      if (!resp.ok) return null;
      const parsed = (await resp.json()) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        canonicalPhonemeMap = parsed as CanonicalPhonemeMap;
        return canonicalPhonemeMap;
      }
      return null;
    } catch {
      return null;
    } finally {
      canonicalPhonemePromise = null;
    }
  })();

  return canonicalPhonemePromise;
}

/** Zero-cost Tajweed pause/stop marks and elongation fillers (ڇ, ۜ, ؙ, ۪, ـ). */
const ZERO_COST_MARKERS = new Set([0x0686, 0x06DC, 0x0619, 0x06EA, 0x0640]);

/** Hamza orthographic variants (ء, آ, أ, إ, ٲ). */
const HAMZA_VARIANTS = new Set([0x0621, 0x0622, 0x0623, 0x0625, 0x0672]);

/** Madd vowels and nasal ghunna holds where extra consecutive repeats are natural lengthening. */
const HELD_REPEAT_CODES = new Set([
  0x0627, 0x0648, 0x064A, 0x06E5, 0x06E6, // ا, و, ي, ۥ, ۦ
  0x0645, 0x0646, 0x06BA,                 // م, ن, ں
]);

/** Base phoneme characters used by the pipeline reference encoding. */
const CORE_PHONEMES = new Set(
  'ءآأإٲٱبتثجحخدذرزسشصضطظعغفقكلمنهوياىةۥۦ۾ں'
);

/** Zero-cost glyph equivalences defined by `src/matching/phonetics.py`. */
const CANONICAL_BASE: Readonly<Record<string, string>> = {
  'آ': 'ء',
  'أ': 'ء',
  'إ': 'ء',
  'ٲ': 'ء',
  'ٱ': 'ء',
  'ة': 'ه',
  '۾': 'م',
  'ں': 'ن',
  'ۥ': 'و',
  'ۦ': 'ي',
};

const MATCHED_REF_RANGE = /^(\d+):(\d+):(\d+)-(\d+):(\d+):(\d+)$/;

function canonicalBase(char: string): string | null {
  if (!CORE_PHONEMES.has(char)) return null;
  return CANONICAL_BASE[char] ?? char;
}

export function phonemeBase(token: string): string | null {
  for (const char of token) {
    const base = canonicalBase(char);
    if (base !== null) return base;
  }
  return null;
}

/** Splits canonical reference `ref` into phoneme tokens. */
export function referencePhonemeTokens(ref: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let activeBase: string | null = null;

  for (const char of ref) {
    const base = canonicalBase(char);
    if (base === null) {
      if (activeBase !== null) current += char;
      continue;
    }
    if (activeBase !== null && base !== activeBase) {
      tokens.push(current);
      current = '';
    }
    current += char;
    activeBase = base;
  }

  if (activeBase !== null && current.length > 0) tokens.push(current);
  return tokens;
}

export function referenceBaseSequence(ref: string): string[] {
  return referencePhonemeTokens(ref)
    .map((token) => phonemeBase(token))
    .filter((base): base is string => base !== null);
}

export function attachedBaseSequence(phonemes: ReadonlyArray<{ phoneme: string }>): string[] {
  const bases: string[] = [];
  for (const token of phonemes) {
    const base = phonemeBase(token.phoneme);
    if (base === null) continue;
    if (bases[bases.length - 1] === base) continue;
    bases.push(base);
  }
  return bases;
}

function isHaraka(c: number): boolean {
  return c === 0x064E || c === 0x064F || c === 0x0650;
}

function isSukoon(c: number): boolean {
  return c === 0x0652 || c === 0x06E1;
}

function isTanween(c: number): boolean {
  return c === 0x064B || c === 0x064C || c === 0x064D;
}

/**
 * Exact substitution cost from `src/matching/phonetics.py:_sub_cost_fast`,
 * plus transitive `ت <-> ه` waqf/wasl ta-marbuta equivalence.
 */
export function phoneticSubstitutionCost(a: number, b: number, confusionCost = 0.25): number {
  if (a === b) return 0.0;
  const mn = a < b ? a : b;
  const mx = a < b ? b : a;

  if (HAMZA_VARIANTS.has(a) && HAMZA_VARIANTS.has(b)) return 0.0;

  // Interchangeable Quranic glyphs (0.0)
  if (
    (mn === 0x0645 && mx === 0x06FE) || // م / ۾
    (mn === 0x0646 && mx === 0x06BA) || // ن / ں
    (mn === 0x0648 && mx === 0x06E5) || // و / ۥ
    (mn === 0x064A && mx === 0x06E6) || // ي / ۦ
    (mn === 0x0629 && mx === 0x0647) || // ة / ه
    (mn === 0x0629 && mx === 0x062A) || // ة / ت
    (mn === 0x062A && mx === 0x0647)    // ت / ه (ta marbuta wasl vs waqf)
  ) {
    return 0.0;
  }

  // Harakat vs Sukoon (0.0)
  if ((isSukoon(a) && isHaraka(b)) || (isSukoon(b) && isHaraka(a))) {
    return 0.0;
  }

  // Tanween vs Noon/Ghunna (0.0)
  if ((isTanween(a) && (b === 0x0646 || b === 0x06BA)) || (isTanween(b) && (a === 0x0646 || a === 0x06BA))) {
    return 0.0;
  }

  // Acoustic confusion pairs (0.25)
  if (
    (mn === 0x0627 && mx === 0x064E) || // ا / َ
    (mn === 0x0648 && mx === 0x064F) || // و / ُ
    (mn === 0x064F && mx === 0x06E5) || // ُ / ۥ
    (mn === 0x064A && mx === 0x0650) || // ي / ِ
    (mn === 0x0650 && mx === 0x06E6) || // ِ / ۦ
    (mn === 0x062A && mx === 0x0637) || // ت / ط
    (mn === 0x062C && mx === 0x0632) || // ج / ز
    (mn === 0x062E && mx === 0x063A) || // خ / غ
    (mn === 0x062F && mx === 0x0636) || // د / ض
    (mn === 0x0630 && (mx === 0x0632 || mx === 0x0638)) || // ذ / ز, ظ
    (mn === 0x0633 && mx === 0x0635) || // س / ص
    (mn === 0x0642 && mx === 0x0643) || // ق / ك
    (mn === 0x0621 && mx === 0x0644)    // ء / ل
  ) {
    return confusionCost;
  }

  return 1.0;
}

function deletionCost(refCodes: readonly number[], index: number): number {
  const code = refCodes[index];
  if (ZERO_COST_MARKERS.has(code)) return 0.0;
  if (index > 0 && code === refCodes[index - 1]) {
    return HELD_REPEAT_CODES.has(code) ? 0.0 : 0.25;
  }
  if (HAMZA_VARIANTS.has(code)) return 0.25;
  return 1.0;
}

function insertionCost(hypCodes: readonly number[], index: number): number {
  const code = hypCodes[index];
  if (ZERO_COST_MARKERS.has(code)) return 0.0;
  if (index > 0 && code === hypCodes[index - 1]) {
    return HELD_REPEAT_CODES.has(code) ? 0.0 : 0.25;
  }
  return 1.0;
}

/** Weighted phonetic Levenshtein distance aligned with `src/matching/phonetics.py`. */
export function weightedPhonemeDistance(attachedStr: string, referenceStr: string): number {
  const refCodes = Array.from(referenceStr, (c) => c.codePointAt(0) ?? 0);
  const hypCodes = Array.from(attachedStr, (c) => c.codePointAt(0) ?? 0);
  const n = refCodes.length;
  const m = hypCodes.length;

  let prev = new Array<number>(m + 1);
  prev[0] = 0;
  for (let j = 1; j <= m; j++) {
    prev[j] = prev[j - 1] + insertionCost(hypCodes, j - 1);
  }

  for (let i = 1; i <= n; i++) {
    const dc = deletionCost(refCodes, i - 1);
    const curr = new Array<number>(m + 1);
    curr[0] = prev[0] + dc;
    const rc = refCodes[i - 1];
    for (let j = 1; j <= m; j++) {
      const hc = hypCodes[j - 1];
      const ic = insertionCost(hypCodes, j - 1);
      const sc = phoneticSubstitutionCost(rc, hc);
      const sub = prev[j - 1] + sc;
      const del = prev[j] + dc;
      const ins = curr[j - 1] + ic;
      curr[j] = sub < del ? (sub < ins ? sub : ins) : (del < ins ? del : ins);
    }
    prev = curr;
  }

  return prev[m];
}

function effectiveReferenceLength(referenceStr: string): number {
  let count = 0;
  for (const ch of referenceStr) {
    const code = ch.codePointAt(0) ?? 0;
    if (!ZERO_COST_MARKERS.has(code)) count++;
  }
  return Math.max(count, 1);
}

/** Clamped canonical matching ratio: 1 - (weightedDistance / effectiveRefLength). */
export function phonemeMatchRatio(attachedStr: string, referenceStr: string): number {
  if (!referenceStr) return 1;
  const dist = weightedPhonemeDistance(attachedStr, referenceStr);
  const ratio = 1 - dist / effectiveReferenceLength(referenceStr);
  return Math.max(0, Math.min(1, ratio));
}

/** Legacy sequence edit distance helper preserved for diagnostics/tests. */
export function editDistance(left: readonly string[], right: readonly string[]): number {
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let i = 1; i <= left.length; i++) {
    const current = [i];
    for (let j = 1; j <= right.length; j++) {
      current[j] = Math.min(
        current[j - 1] + 1,
        previous[j] + 1,
        previous[j - 1] + (left[i - 1] === right[j - 1] ? 0 : 1)
      );
    }
    previous = current;
  }
  return previous[right.length];
}

/**
 * Derives surah tempo from the surah itself:
 * median `(word.end - word.start) / hold-weighted attached phoneme count` (ms/phoneme).
 */
export function deriveMillisecondsPerPhoneme(surah: SurahItem): number | null {
  const samples: number[] = [];
  const words: AlignedWord[] = [...(surah.intro?.words ?? [])];
  for (const ayah of surah.ayahs ?? []) {
    for (const segment of ayah.segments ?? []) {
      words.push(...(segment.words ?? []));
    }
  }

  for (const word of words) {
    const attached = word.phonemes ?? [];
    const weight = weightedPhonemeCount(attached);
    if (weight <= 0) continue;
    if (referenceBaseSequence(word.ref ?? word.word ?? '').length === 0) continue;

    const wordDuration = word.end - word.start;
    if (!Number.isFinite(wordDuration) || wordDuration <= 0) continue;
    samples.push(wordDuration / weight);
  }

  if (samples.length === 0) return null;

  samples.sort((a, b) => a - b);
  const middle = Math.floor(samples.length / 2);
  const median = samples.length % 2 === 1
    ? samples[middle]
    : (samples[middle - 1] + samples[middle]) / 2;
  return median * 1000;
}

/** Reads canonical word index range from `matched_ref`. */
export function canonicalWordIndices(
  matchedRef: string | undefined,
  surahNumber: number,
  ayahNumber: number
): number[] | null {
  if (!matchedRef) return null;

  const match = MATCHED_REF_RANGE.exec(matchedRef.trim());
  if (!match) return null;

  const values = match.slice(1).map(Number);
  if (values.some((value) => !Number.isInteger(value))) return null;

  const [startSurah, startAyah, startWord, endSurah, endAyah, endWord] = values;
  if (startSurah !== surahNumber || endSurah !== surahNumber) return null;
  if (startAyah !== ayahNumber || endAyah !== ayahNumber) return null;
  if (startWord < 1 || endWord < startWord) return null;

  const indices: number[] = [];
  for (let index = startWord; index <= endWord; index++) indices.push(index);
  return indices;
}

export function getCachedQuranWord(
  surahNumber: number,
  ayahNumber: number,
  wordIndex1Based: number
): string | null {
  if (!Number.isInteger(wordIndex1Based) || wordIndex1Based < 1) return null;
  const surah = Quran.surahs.find((item) => item.id === surahNumber);
  const verse = surah?.verses.find((item) => item.id === ayahNumber);
  const arabic = verse?.words[wordIndex1Based - 1]?.arabic;
  return typeof arabic === 'string' && arabic.length > 0 ? arabic : null;
}

export function computeMissingWordTimestamp(
  ayah: AyahItem,
  surahNumber: number,
  missingIndex: number,
  minCanonicalIndex?: number,
  maxCanonicalIndex?: number
): number {
  const ayahStart = Number.isFinite(ayah.start) ? ayah.start : 0;
  const nonRepeat = (ayah.segments ?? []).filter((segment) => !segment.is_repetition);
  const sourceSegments = nonRepeat.length > 0 ? nonRepeat : (ayah.segments ?? []);

  const located: Array<{ index: number; word: AlignedWord }> = [];
  for (const segment of sourceSegments) {
    for (const word of segment.words ?? []) {
      const parts = word.location.split(':').map(Number);
      if (parts.length !== 3 || parts.some((part) => !Number.isInteger(part))) continue;
      if (parts[0] !== surahNumber || parts[1] !== ayah.ayah) continue;
      located.push({ index: parts[2], word });
    }
  }
  located.sort((a, b) => a.index - b.index || a.word.start - b.word.start);

  let prev: { index: number; word: AlignedWord } | null = null;
  let next: { index: number; word: AlignedWord } | null = null;
  for (const entry of located) {
    if (entry.index < missingIndex) {
      prev = entry;
    } else if (entry.index > missingIndex) {
      next = entry;
      break;
    }
  }

  if (prev && next) {
    const gap = next.word.start - prev.word.end;
    if (gap > 0 && Number.isFinite(gap)) {
      const fraction = (missingIndex - prev.index) / (next.index - prev.index);
      return round(prev.word.end + gap * fraction, 3);
    }
    return round(Math.max(0, prev.word.end), 3);
  }

  if (prev) {
    if (Number.isFinite(ayah.end) && ayah.end > prev.word.end) {
      const span = ayah.end - prev.word.end;
      const tailEnd = maxCanonicalIndex && maxCanonicalIndex > prev.index ? maxCanonicalIndex : missingIndex;
      const slots = Math.max(2, tailEnd - prev.index + 1);
      const fraction = Math.min(1, (missingIndex - prev.index) / slots);
      return round(prev.word.end + span * fraction, 3);
    }
    return round(Math.max(0, prev.word.end), 3);
  }

  if (next) {
    if (next.word.start > ayahStart) {
      const span = next.word.start - ayahStart;
      const leadStart = minCanonicalIndex && minCanonicalIndex < next.index ? minCanonicalIndex : 1;
      const slots = Math.max(2, next.index - leadStart + 1);
      const fraction = Math.max(0, Math.min(1, (missingIndex - leadStart + 1) / slots));
      return round(ayahStart + span * fraction, 3);
    }
    return round(Math.max(0, next.word.start), 3);
  }

  return ayahStart;
}

function presentWordIndices(ayah: AyahItem, surahNumber: number): Set<number> {
  const present = new Set<number>();
  for (const segment of ayah.segments ?? []) {
    for (const word of segment.words ?? []) {
      const parts = word.location.split(':').map(Number);
      if (parts.length !== 3 || parts.some((part) => !Number.isInteger(part))) continue;
      if (parts[0] !== surahNumber || parts[1] !== ayah.ayah) continue;
      present.add(parts[2]);
    }
  }
  return present;
}

function isPreIntroSegment(segment: AyahSegment, introStart: number | undefined): boolean {
  if (introStart === undefined || !Number.isFinite(introStart) || introStart <= 0) return false;
  return Number.isFinite(segment.end) && segment.end < introStart;
}

function isPreIntroAyah(ayah: AyahItem, introStart: number | undefined): boolean {
  if (introStart === undefined || !Number.isFinite(introStart) || introStart <= 0) return false;
  const segments = ayah.segments ?? [];
  if (segments.length === 0) return false;
  return segments.every((segment) => isPreIntroSegment(segment, introStart));
}

function wordIssueId(prefix: string, word: AlignedWord, segmentIndex: number): string {
  return `${prefix}_${word.location}_${segmentIndex}`;
}

function baseIssue(
  id: string,
  surahNumber: number,
  ayahNumber: number,
  location: string,
  word: string,
  timestamp: number
) {
  return { id, surah_number: surahNumber, ayah_number: ayahNumber, location, word, timestamp };
}

function isWordReviewed(word: AlignedWord, id: string, resolvedIds: Set<string>): boolean {
  return resolvedIds.has(id) || word.is_verified === true;
}

function resolveWordPhoneticRef(word: AlignedWord, surahNumber: number, ayahNumber: number): string | null {
  const explicit = word.ref?.trim();
  if (explicit) return explicit;
  const parts = word.location.split(':').map(Number);
  if (parts.length === 3 && Number.isInteger(parts[2])) {
    return getCanonicalWordPhoneme(surahNumber, ayahNumber, parts[2]);
  }
  return null;
}

function largestInternalGap(
  phonemes: ReadonlyArray<{ phoneme: string; start: number; end: number }>
): { index: number; gap: number; previous: string; next: string } | null {
  let best: { index: number; gap: number; previous: string; next: string } | null = null;

  for (let index = 1; index < phonemes.length; index++) {
    const previous = phonemes[index - 1];
    const next = phonemes[index];
    if (!Number.isFinite(previous.end) || !Number.isFinite(next.start)) continue;
    const gap = next.start - previous.end;
    if (best === null || gap > best.gap) {
      best = { index, gap, previous: previous.phoneme, next: next.phoneme };
    }
  }

  return best;
}

/**
 * Word-level Revise checks. At most one issue is emitted per word so the Revise
 * list stays accurate and actionable. No data is mutated.
 */
function wordIssuesForWord(
  word: AlignedWord,
  surahNumber: number,
  ayahNumber: number,
  segmentIndex: number,
  resolvedIds: Set<string>
): ConfidenceIssue[] {
  const phonemes = word.phonemes ?? [];
  const attachedStr = phonemes.map((p) => p.phoneme ?? '').join('');
  const phoneticRef = resolveWordPhoneticRef(word, surahNumber, ayahNumber);

  if (phoneticRef && attachedStr.length > 0) {
    const distance = weightedPhonemeDistance(attachedStr, phoneticRef);
    const ratio = distance / effectiveReferenceLength(phoneticRef);
    if (distance >= PHONEME_MISMATCH_MIN_COST - 1e-6 && ratio >= PHONEME_MISMATCH_MIN_RATIO - 1e-6) {
      const id = wordIssueId('phoneme_mismatch', word, segmentIndex);
      const matchRatio = phonemeMatchRatio(attachedStr, phoneticRef);
      return [{
        ...baseIssue(id, surahNumber, ayahNumber, word.location, word.word, word.start),
        type: 'phoneme_mismatch',
        message: `Phonemes '${attachedStr}' differ from reference '${phoneticRef}' (dist ${round(distance, 2)})`,
        severity: 'warning',
        resolved: isWordReviewed(word, id, resolvedIds),
        ref: phoneticRef,
        phoneme_mismatch: {
          edit_distance: round(distance, 2),
          match_ratio: round(matchRatio, 3),
          reference: phoneticRef,
          attached: attachedStr,
        },
      } as ConfidenceIssue];
    }
  }

  const gap = largestInternalGap(phonemes);
  if (gap !== null && gap.gap > PHONEME_GAP_SECONDS) {
    const id = wordIssueId('phoneme_gap', word, segmentIndex);
    return [{
      ...baseIssue(id, surahNumber, ayahNumber, word.location, word.word, word.start),
      type: 'phoneme_gap',
      message: `Phonemes ${gap.previous} → ${gap.next} are separated by ${round(gap.gap, 2)}s`,
      severity: 'warning',
      resolved: isWordReviewed(word, id, resolvedIds),
      ref: phoneticRef ?? word.ref,
      phoneme_gap: {
        index: gap.index,
        gap_seconds: round(gap.gap, 3),
        threshold: PHONEME_GAP_SECONDS,
        previous_phoneme: gap.previous,
        next_phoneme: gap.next,
      },
    } as ConfidenceIssue];
  }

  return [];
}

function extraSegmentIssue(
  segment: AyahSegment,
  surahNumber: number,
  ayahNumber: number,
  introStart: number | undefined,
  resolvedIds: Set<string>
): ConfidenceIssue | null {
  if (!isPreIntroSegment(segment, introStart)) return null;

  const firstWord = segment.words?.[0];
  const location = firstWord?.location ?? `${surahNumber}:${ayahNumber}:1`;
  const label = segment.words?.map((word) => word.word).join(' ').trim() || `[segment ${segment.segment}]`;
  const id = `extra_segment_${surahNumber}:${ayahNumber}:${segment.segment}`;

  return {
    ...baseIssue(id, surahNumber, ayahNumber, location, label, segment.start),
    type: 'extra_segment',
    message: 'Segment ends before surah intro starts',
    severity: 'warning',
    resolved: resolvedIds.has(id),
  };
}

function compareIssues(a: ConfidenceIssue, b: ConfidenceIssue): number {
  const priority = ISSUE_PRIORITY[a.type] - ISSUE_PRIORITY[b.type];
  if (priority !== 0) return priority;
  if (a.timestamp !== b.timestamp) return a.timestamp - b.timestamp;
  if (a.ayah_number !== b.ayah_number) return a.ayah_number - b.ayah_number;
  return a.location.localeCompare(b.location);
}

/** Audits one surah. Never edits `surah`. */
export function auditSurah(surah: SurahItem, resolvedIds: Set<string>): ConfidenceIssue[] {
  const issues: ConfidenceIssue[] = [];
  const surahNumber = surah.surah_number;
  const introStart = surah.intro?.start;

  for (const ayah of surah.ayahs ?? []) {
    for (let segmentIndex = 0; segmentIndex < (ayah.segments ?? []).length; segmentIndex++) {
      const segment = ayah.segments[segmentIndex];

      const extra = extraSegmentIssue(segment, surahNumber, ayah.ayah, introStart, resolvedIds);
      if (extra) issues.push(extra);

      if (isPreIntroSegment(segment, introStart)) continue;

      const segmentWords = segment.words ?? [];
      for (let wordIndex = 0; wordIndex < segmentWords.length; wordIndex++) {
        issues.push(...wordIssuesForWord(
          segmentWords[wordIndex],
          surahNumber,
          ayah.ayah,
          segmentIndex,
          resolvedIds
        ));
      }
    }

    const presentIndices = presentWordIndices(ayah, surahNumber);

    let indicesToCheck: number[] | null = canonicalWordIndices(ayah.matched_ref, surahNumber, ayah.ayah);
    if (indicesToCheck === null && !ayah.is_repetition && presentIndices.size >= 2) {
      const sorted = Array.from(presentIndices).sort((a, b) => a - b);
      const interiorMissing: number[] = [];
      for (let i = 0; i < sorted.length - 1; i++) {
        const gap = sorted[i + 1] - sorted[i];
        if (gap > 1 && gap <= 9) {
          for (let w = sorted[i] + 1; w < sorted[i + 1]; w++) {
            interiorMissing.push(w);
          }
        }
      }
      if (interiorMissing.length > 0) indicesToCheck = interiorMissing;
    }

    if (indicesToCheck === null) continue;
    if (isPreIntroAyah(ayah, introStart)) continue;

    const minCanonicalIndex = indicesToCheck[0];
    const maxCanonicalIndex = indicesToCheck[indicesToCheck.length - 1];

    for (const index of indicesToCheck) {
      if (presentIndices.has(index)) continue;

      const location = `${surahNumber}:${ayah.ayah}:${index}`;
      const id = `missing_word_${location}`;
      const wordLabel = getCachedQuranWord(surahNumber, ayah.ayah, index) ?? `[word ${index}]`;
      const gapTimestamp = computeMissingWordTimestamp(
        ayah,
        surahNumber,
        index,
        minCanonicalIndex,
        maxCanonicalIndex
      );
      issues.push({
        ...baseIssue(id, surahNumber, ayah.ayah, location, wordLabel, gapTimestamp),
        type: 'missing_word',
        message: `Canonical word ${index} is missing from ayah ${ayah.ayah}`,
        severity: 'critical',
        resolved: resolvedIds.has(id),
      });
    }
  }

  const uniqueIssues = new Map<string, ConfidenceIssue>();
  for (const issue of issues) {
    if (!uniqueIssues.has(issue.id)) uniqueIssues.set(issue.id, issue);
  }

  return Array.from(uniqueIssues.values()).sort(compareIssues);
}
