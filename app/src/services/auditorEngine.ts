/**
 * Deterministic, read-only Revise auditor.
 *
 * No external reference artifacts, GT diffs, cause tags, confidence inference,
 * silence inference, or automatic aligner/timing edits are used. All output is
 * based on the loaded project and the canonical `tokens.txt` phoneme inventory.
 *
 * The check set was calibrated offline from saved alignment outputs; no
 * reference artifacts, ground-truth labels, or cause tags are embedded.
 * Checks that proved mostly false on saved outputs (short duration, raw score,
 * generic 80% coverage) are intentionally not emitted.
 */

import type { AlignedWord, AyahItem, AyahSegment, ConfidenceIssue, IssueType, PhonemeItem, SurahItem } from '../types/aligner';
import { phonemeHoldWeight, tokenBaseRun, weightedPhonemeCount } from './holdDetection';
import { round } from './jsonGuards';

/** Revise issue codes. Missing words are always first. */
export type ReviseIssueType = IssueType;

/** Threshold for plain words (no Tajweed madd/shadda/ghunna) exceeding expected duration. */
export const WORD_TOO_LONG_RATIO = 1.8;

/** Plain single-phoneme multiplier above derived surah tempo before flagging overrun. */
export const PLAIN_PHONEME_MAX_RATIO = 3.0;

/** Minimum ceiling (seconds) for an individual non-hold phoneme before flagging overrun. */
export const PLAIN_PHONEME_MIN_CEILING_SECONDS = 0.85;

/** Maximum allowed duration (seconds) for a Madd phoneme (up to 6 harakat / expressive pause). */
export const MAX_MADD_SECONDS = 6.0;

/** Maximum allowed duration (seconds) for Ghunna / nasal hold phonemes. */
export const MAX_GHUNNA_SECONDS = 5.0;

/** Maximum allowed duration (seconds) for Shadda consonant holds. */
export const MAX_SHADDA_SECONDS = 4.0;

/** A segment-final mismatch above this duration ratio (beyond holds) is a terminal drift. */
export const TERMINAL_MISMATCH_MIN_RATIO = 1.6;

/** Any word with at least this many edit distances is always a mismatch. */
export const PHONEME_MISMATCH_STRONG_EDITS = 3;

/** A silence gap between two phonemes inside one word is an aligner fault. */
export const PHONEME_GAP_SECONDS = 0.35;

/** Float guard so a ratio exactly at a threshold is not flagged. */
const RATIO_EPSILON = 1e-6;

/** Revise order. No type is automatically applied. */
export const ISSUE_PRIORITY: Readonly<Record<IssueType, number>> = {
  missing_word: 0,
  word_too_long: 1,
  phoneme_mismatch: 2,
  phoneme_gap: 3,
  extra_segment: 4,
};

/** Base phoneme characters used by the pipeline reference encoding. */
const CORE_PHONEMES = new Set(
  'ءآأإٲٱبتثجحخدذرزسشصضطظعغفقكلمنهوياىةۥۦ۾ں'
);

/** Zero-cost glyph equivalences defined by the phonetic cost table. */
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

/** Returns canonical base phoneme of a character, or null for marks. */
function canonicalBase(char: string): string | null {
  if (!CORE_PHONEMES.has(char)) return null;
  return CANONICAL_BASE[char] ?? char;
}

/** Base phoneme letter of an attached phoneme token. */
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

/** Canonical base-letter sequence of a reference string. */
export function referenceBaseSequence(ref: string): string[] {
  return referencePhonemeTokens(ref)
    .map((token) => phonemeBase(token))
    .filter((base): base is string => base !== null);
}

/** Canonical base-letter sequence of attached phoneme tokens. */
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

/** Levenshtein edit distance over canonical base letters. */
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

/** Clamped canonical matching ratio: matched reference phonemes / reference count. */
export function phonemeMatchRatio(attached: readonly string[], reference: readonly string[]): number {
  if (reference.length === 0) return 1;
  const distance = editDistance(attached, reference);
  const matched = Math.max(0, reference.length - distance);
  return Math.max(0, Math.min(1, matched / reference.length));
}

/**
 * Derives surah tempo from the surah itself:
 * median `(word.end - word.start) / hold-weighted attached phoneme count`,
 * in ms per weighted phoneme.
 *
 * Hold weighting comes from `tokens.txt` repeated-base tokens, so a legitimate
 * madd raises its own expected duration instead of being exempted wholesale.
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
    // Cloud/exported JSON strips `word.ref`; fall back to `word.word` so tempo
    // derivation still works across every project source.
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

/**
 * True when every segment of an ayah finishes before the surah intro begins.
 *
 * Such an ayah is a spurious pre-intro fragment; the real ayah is repeated
 * later, after the intro. Its `matched_ref` range is meaningless for the body,
 * so it is reported once as `extra_segment` instead of as several
 * `missing_word` issues taken from a truncated fragment.
 */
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

interface WordTiming {
  duration: number;
  expectedDuration: number;
  durationRatio: number;
  phonemeWeight: number;
}

type PhonemeHoldRole = 'madd' | 'ghunna' | 'shadda' | 'plain';

interface PhonemeTimingViolation {
  phoneme: string;
  role: PhonemeHoldRole;
  duration: number;
  expected: number;
  maxAllowed: number;
  overrunRatio: number;
}

const MADD_BASES = new Set(['ا', 'و', 'ي', 'ى']);
const NASAL_BASES = new Set(['ن', 'م', 'ں', '۾']);
const EXPLICIT_GHUNNA_CHARS = /[\u0619\u06DC\u06EAں۾]/;
const EXPLICIT_MADD_MARKS = /[\u0653\u0670\u06E1\u06ED]/;
const ARABIC_SHADDA = '\u0651';

function wordHasShaddaOnBase(word: AlignedWord, targetBase: string): boolean {
  const texts = [word.word ?? '', word.ref ?? ''];
  for (const text of texts) {
    let lastBase: string | null = null;
    for (const char of text) {
      const base = canonicalBase(char);
      if (base !== null) {
        if (base === targetBase && lastBase === targetBase) return true;
        lastBase = base;
      } else if (char === ARABIC_SHADDA && lastBase === targetBase) {
        return true;
      }
    }
  }
  return false;
}

function classifyPhonemeHold(
  word: AlignedWord,
  phoneme: PhonemeItem,
  index: number,
  totalPhonemes: number,
  isLastInSegment: boolean,
): PhonemeHoldRole {
  const token = phoneme.phoneme ?? '';
  const base = phonemeBase(token);
  const run = tokenBaseRun(token);

  if (
    EXPLICIT_GHUNNA_CHARS.test(token) ||
    (base !== null && NASAL_BASES.has(base) && (run >= 2 || token.includes(ARABIC_SHADDA) || wordHasShaddaOnBase(word, base)))
  ) {
    return 'ghunna';
  }

  const wordText = `${word.word ?? ''} ${word.ref ?? ''}`;
  const isMaddLetter = token.includes('آ') || (base !== null && MADD_BASES.has(base));
  if (
    isMaddLetter && (
      token.includes('آ') ||
      run >= 2 ||
      EXPLICIT_MADD_MARKS.test(token) ||
      EXPLICIT_MADD_MARKS.test(wordText) ||
      (isLastInSegment && index >= totalPhonemes - 2)
    )
  ) {
    return 'madd';
  }

  if (token.includes(ARABIC_SHADDA) || run >= 2 || (base !== null && wordHasShaddaOnBase(word, base))) {
    return 'shadda';
  }

  return 'plain';
}

function phonemeBudget(
  word: AlignedWord,
  phoneme: PhonemeItem,
  index: number,
  totalPhonemes: number,
  isLastInSegment: boolean,
  baseSec: number,
): { role: PhonemeHoldRole; expected: number; maxAllowed: number } {
  const role = classifyPhonemeHold(word, phoneme, index, totalPhonemes, isLastInSegment);
  const weight = phonemeHoldWeight(phoneme.phoneme ?? '');

  if (role === 'madd') {
    const expected = baseSec * Math.max(weight, 2.0);
    return {
      role,
      expected,
      maxAllowed: Math.max(MAX_MADD_SECONDS, expected * 1.5),
    };
  }
  if (role === 'ghunna') {
    const expected = baseSec * Math.max(weight, 2.0);
    return {
      role,
      expected,
      maxAllowed: Math.max(MAX_GHUNNA_SECONDS, expected * 1.5),
    };
  }
  if (role === 'shadda') {
    const expected = baseSec * Math.max(weight, 1.5);
    return {
      role,
      expected,
      maxAllowed: Math.max(MAX_SHADDA_SECONDS, expected * 1.5),
    };
  }

  const expected = baseSec * weight;
  const plainRatio = isLastInSegment ? PLAIN_PHONEME_MAX_RATIO : PLAIN_PHONEME_MAX_RATIO + 0.5;
  return {
    role: 'plain',
    expected,
    maxAllowed: Math.max(expected * plainRatio, PLAIN_PHONEME_MIN_CEILING_SECONDS),
  };
}

function inspectWordPhonemeTimings(
  word: AlignedWord,
  msPerPhoneme: number | null,
  isLastInSegment: boolean,
): {
  timing: WordTiming | null;
  tooLong: boolean;
  worstPhoneme: PhonemeTimingViolation | null;
  hasHoldPhoneme: boolean;
  effectiveRatio: number;
} {
  const timing = timingForWord(word, msPerPhoneme);
  if (timing === null || msPerPhoneme === null || msPerPhoneme <= 0) {
    return { timing, tooLong: false, worstPhoneme: null, hasHoldPhoneme: false, effectiveRatio: 0 };
  }

  const baseSec = msPerPhoneme / 1000;
  const phonemes = word.phonemes ?? [];
  let worstPhoneme: PhonemeTimingViolation | null = null;
  let hasHoldPhoneme = false;
  let totalExpectedBudget = 0;

  for (let index = 0; index < phonemes.length; index++) {
    const p = phonemes[index];
    const pDur = p.end - p.start;
    if (!Number.isFinite(pDur) || pDur < 0) continue;

    const budget = phonemeBudget(word, p, index, phonemes.length, isLastInSegment, baseSec);
    if (budget.role !== 'plain') hasHoldPhoneme = true;
    totalExpectedBudget += budget.expected;

    if (pDur > budget.maxAllowed + RATIO_EPSILON) {
      const overrunRatio = pDur / budget.maxAllowed;
      if (!worstPhoneme || overrunRatio > worstPhoneme.overrunRatio) {
        worstPhoneme = {
          phoneme: p.phoneme,
          role: budget.role,
          duration: pDur,
          expected: budget.expected,
          maxAllowed: budget.maxAllowed,
          overrunRatio,
        };
      }
    }
  }

  const effectiveRatio = totalExpectedBudget > 0 ? timing.duration / totalExpectedBudget : timing.durationRatio;
  // Whole-word check applies to plain words (no Tajweed holds) when stretched well past
  // expected tempo, whether at a pause or mid-segment (higher tolerance mid-segment so
  // slight prosodic variation is ignored while swallowed silences are still caught).
  const plainWordRatioThreshold = isLastInSegment ? WORD_TOO_LONG_RATIO : WORD_TOO_LONG_RATIO + 0.5;
  const plainWordTooLong =
    !hasHoldPhoneme &&
    effectiveRatio > plainWordRatioThreshold + RATIO_EPSILON &&
    timing.duration > PLAIN_PHONEME_MIN_CEILING_SECONDS;

  return {
    timing,
    tooLong: worstPhoneme !== null || plainWordTooLong,
    worstPhoneme,
    hasHoldPhoneme,
    effectiveRatio,
  };
}

function timingForWord(word: AlignedWord, msPerPhoneme: number | null): WordTiming | null {
  if (msPerPhoneme === null || msPerPhoneme <= 0) return null;

  const phonemeWeight = weightedPhonemeCount(word.phonemes ?? []);
  if (phonemeWeight <= 0) return null;

  const duration = word.end - word.start;
  if (!Number.isFinite(duration) || duration <= 0) return null;

  const expectedDuration = (phonemeWeight * msPerPhoneme) / 1000;
  if (expectedDuration <= 0) return null;

  return {
    duration,
    expectedDuration,
    durationRatio: duration / expectedDuration,
    phonemeWeight,
  };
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
 * list stays short and actionable. No data is mutated.
 */
function wordIssuesForWord(
  word: AlignedWord,
  surahNumber: number,
  ayahNumber: number,
  segmentIndex: number,
  isLastInSegment: boolean,
  msPerPhoneme: number | null,
  resolvedIds: Set<string>
): ConfidenceIssue[] {
  const hasExplicitRef = Boolean(word.ref && word.ref.trim());
  const reference = referenceBaseSequence(hasExplicitRef ? word.ref! : (word.word ?? ''));
  const phonemes = word.phonemes ?? [];
  const attached = attachedBaseSequence(phonemes);
  const { timing, tooLong, worstPhoneme, effectiveRatio } = inspectWordPhonemeTimings(
    word,
    msPerPhoneme,
    isLastInSegment,
  );

  if (tooLong && timing !== null) {
    const id = wordIssueId('word_too_long', word, segmentIndex);
    const message = worstPhoneme
      ? worstPhoneme.role === 'plain'
        ? `Phoneme '${worstPhoneme.phoneme}' lasted ${round(worstPhoneme.duration, 2)}s vs ${round(worstPhoneme.expected, 2)}s expected`
        : `Phoneme '${worstPhoneme.phoneme}' (${worstPhoneme.role}) lasted ${round(worstPhoneme.duration, 2)}s (max ${round(worstPhoneme.maxAllowed, 1)}s)`
      : `Word lasts ${round(timing.duration, 2)}s vs ${round(timing.expectedDuration, 2)}s expected`;
    return [{
      ...baseIssue(id, surahNumber, ayahNumber, word.location, word.word, word.start),
      type: 'word_too_long',
      message,
      // Only missing_word is critical; timing/hold alerts stay normal warnings.
      severity: 'warning',
      resolved: isWordReviewed(word, id, resolvedIds),
      duration: round(timing.duration, 2),
      expected_duration: round(timing.expectedDuration, 2),
      ms_per_phoneme: round(msPerPhoneme ?? 0, 1),
      ref: word.ref,
      timing: {
        duration_seconds: round(timing.duration, 3),
        expected_duration_seconds: round(timing.expectedDuration, 3),
        duration_ratio: round(effectiveRatio, 3),
        ms_per_phoneme: round(msPerPhoneme ?? 0, 1),
        phoneme_weight: round(timing.phonemeWeight, 3),
        max_ratio: WORD_TOO_LONG_RATIO,
      },
    } as ConfidenceIssue];
  }

  if (reference.length > 0 && phonemes.length > 0) {
    const distance = editDistance(attached, reference);
    const matchRatio = phonemeMatchRatio(attached, reference);
    const terminalMismatch =
      hasExplicitRef &&
      isLastInSegment &&
      timing !== null &&
      effectiveRatio > TERMINAL_MISMATCH_MIN_RATIO + RATIO_EPSILON &&
      distance >= 2;
    // Without explicit `ref`, Uthmani orthography can vary by 1-2 silent letters,
    // so only flag clear mismatches (>= 3 edits AND low base-letter agreement).
    const strongMismatch =
      distance >= PHONEME_MISMATCH_STRONG_EDITS &&
      (hasExplicitRef || matchRatio < 0.6);

    if (terminalMismatch || strongMismatch) {
      const id = wordIssueId('phoneme_mismatch', word, segmentIndex);
      return [{
        ...baseIssue(id, surahNumber, ayahNumber, word.location, word.word, word.start),
        type: 'phoneme_mismatch',
        message: `Attached phonemes differ from reference by ${distance} edit(s)`,
        severity: 'warning',
        resolved: isWordReviewed(word, id, resolvedIds),
        ref: word.ref,
        timing: timing === null ? undefined : {
          duration_seconds: round(timing.duration, 3),
          expected_duration_seconds: round(timing.expectedDuration, 3),
          duration_ratio: round(effectiveRatio, 3),
          ms_per_phoneme: round(msPerPhoneme ?? 0, 1),
          phoneme_weight: round(timing.phonemeWeight, 3),
          max_ratio: WORD_TOO_LONG_RATIO,
        },
        phoneme_mismatch: {
          edit_distance: distance,
          match_ratio: round(matchRatio, 3),
          reference: reference.join(''),
          attached: attached.join(''),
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
      ref: word.ref,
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

/** A segment ending before intro starts cannot belong to recitation body. */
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
  const msPerPhoneme = deriveMillisecondsPerPhoneme(surah);
  const introStart = surah.intro?.start;

  for (const ayah of surah.ayahs ?? []) {
    for (let segmentIndex = 0; segmentIndex < (ayah.segments ?? []).length; segmentIndex++) {
      const segment = ayah.segments[segmentIndex];

      const extra = extraSegmentIssue(segment, surahNumber, ayah.ayah, introStart, resolvedIds);
      if (extra) issues.push(extra);

      // A spurious pre-intro fragment is reported once as `extra_segment`;
      // per-word timing/phoneme checks inside it would be redundant noise.
      if (isPreIntroSegment(segment, introStart)) continue;

      const segmentWords = segment.words ?? [];
      for (let wordIndex = 0; wordIndex < segmentWords.length; wordIndex++) {
        issues.push(...wordIssuesForWord(
          segmentWords[wordIndex],
          surahNumber,
          ayah.ayah,
          segmentIndex,
          wordIndex === segmentWords.length - 1,
          msPerPhoneme,
          resolvedIds
        ));
      }
    }

    const presentIndices = presentWordIndices(ayah, surahNumber);
    const ayahTimestamp = Number.isFinite(ayah.start) ? ayah.start : 0;

    let indicesToCheck: number[] | null = canonicalWordIndices(ayah.matched_ref, surahNumber, ayah.ayah);
    if (indicesToCheck === null && !ayah.is_repetition && presentIndices.size >= 2) {
      // Cloud/exported timing JSON omits `matched_ref`, so check small interior gaps (1..8 words)
      // between aligned words inside the same ayah without hallucinating trailing/partial ranges.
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

    // A spurious pre-intro fragment is already reported as `extra_segment`.
    // Its truncated word list must not be read as missing words of the real ayah.
    if (isPreIntroAyah(ayah, introStart)) continue;

    for (const index of indicesToCheck) {
      if (presentIndices.has(index)) continue;

      const location = `${surahNumber}:${ayah.ayah}:${index}`;
      const id = `missing_word_${location}`;
      issues.push({
        ...baseIssue(id, surahNumber, ayah.ayah, location, `[word ${index}]`, ayahTimestamp),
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
