/**
 * Deterministic Auditor Engine for Quranic recitation datasets.
 *
 * The app reports only facts available in the loaded project:
 *
 *  1. missing_word       - a canonical word index has no attached word.
 *  2. timing_drift       - the last word of a segment has both its duration
 *                          and final phoneme extended beyond the surah tempo.
 *  3. coverage_shortfall - attached phonemes are at least two fewer than the
 *                          canonical reference phonemes.
 *  4. reference_mismatch - canonical base sequence differs by three or more
 *                          edits from the reference base sequence.
 *  5. extra_segment      - a segment ends before the surah intro begins.
 *
 * Revise order is fixed by ISSUE_PRIORITY, not by the order issues were found.
 */

import type { AlignedWord, AyahItem, AyahSegment, ConfidenceIssue, IssueType, SurahItem } from '../types/aligner';

/** A word must exceed this multiple of its expected duration to be drift. */
export const TIMING_DRIFT_DURATION_RATIO = 1.5;

/** Its final phoneme must also exceed this multiple of the surah tempo. */
export const TIMING_DRIFT_LAST_PHONEME_RATIO = 1.6;

/** A word must be short by at least this many phonemes to be a coverage issue. */
export const COVERAGE_SHORTFALL_MIN_DEFICIT = 2;

/** A word must differ by at least this many canonical edits to be a mismatch. */
export const REFERENCE_MISMATCH_MIN_DISTANCE = 3;

/** Revise priority: missing words first, then critical drift, then reference facts. */
export const ISSUE_PRIORITY: Readonly<Record<IssueType, number>> = {
  missing_word: 0,
  timing_drift: 1,
  coverage_shortfall: 2,
  reference_mismatch: 3,
  extra_segment: 4,
};

/** Base phoneme characters used by the reference encoding. */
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

/** Returns the canonical base phoneme of a character, or null for marks/diacritics. */
function canonicalBase(char: string): string | null {
  if (!CORE_PHONEMES.has(char)) return null;
  return CANONICAL_BASE[char] ?? char;
}

/**
 * Base phoneme letter of an attached phoneme token. Diacritics and Tajweed
 * marks are ignored; glyph variants are canonicalised.
 */
export function phonemeBase(token: string): string | null {
  for (const char of token) {
    const base = canonicalBase(char);
    if (base !== null) return base;
  }
  return null;
}

/**
 * Splits a canonical reference string into phoneme tokens. A token is one base
 * phoneme (including a run of identical base phonemes used for elongation)
 * together with the diacritics/Tajweed marks attached to it.
 */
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
      const substitution = previous[j - 1] + (left[i - 1] === right[j - 1] ? 0 : 1);
      current[j] = Math.min(
        current[j - 1] + 1,
        previous[j] + 1,
        substitution
      );
    }
    previous = current;
  }

  return previous[right.length];
}

/**
 * Derives the recitation tempo from the active surah itself: the median
 * duration per attached phoneme. Returns null when the surah contains no
 * usable phoneme evidence.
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
    if (attached.length === 0) continue;
    if (referenceBaseSequence(word.ref ?? '').length === 0) continue;

    const wordDuration = word.end - word.start;
    if (!Number.isFinite(wordDuration) || wordDuration <= 0) continue;
    samples.push(wordDuration / attached.length);
  }

  if (samples.length === 0) return null;

  samples.sort((a, b) => a - b);
  const middle = Math.floor(samples.length / 2);
  const median = samples.length % 2 === 1
    ? samples[middle]
    : (samples[middle - 1] + samples[middle]) / 2;
  return median * 1000;
}

/**
 * Reads the canonical word index range stored on an ayah (e.g. "78:7:1-78:7:2").
 * Returns null when the ayah carries no canonical range.
 */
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

function round(value: number, decimals: number): number {
  const factor = Math.pow(10, decimals);
  return Math.round(value * factor) / factor;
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
  return {
    id,
    surah_number: surahNumber,
    ayah_number: ayahNumber,
    location,
    word,
    timestamp,
  };
}

function isWordReviewed(
  word: AlignedWord,
  id: string,
  resolvedIds: Set<string>
): boolean {
  return resolvedIds.has(id) || word.is_verified === true;
}

/**
 * Detects end-extension drift using only data already in the project:
 * the word must end its segment, and both its duration and final phoneme
 * duration must exceed the same surah's tempo.
 */
function timingIssueForWord(
  word: AlignedWord,
  surahNumber: number,
  ayahNumber: number,
  segmentIndex: number,
  isLastInSegment: boolean,
  msPerPhoneme: number | null,
  resolvedIds: Set<string>
): ConfidenceIssue | null {
  if (msPerPhoneme === null || msPerPhoneme <= 0) return null;
  if (!isLastInSegment) return null;

  const refTokens = referencePhonemeTokens(word.ref ?? '');
  const phonemes = word.phonemes ?? [];
  if (refTokens.length === 0 || phonemes.length === 0) return null;

  const duration = word.end - word.start;
  if (!Number.isFinite(duration) || duration <= 0) return null;

  const expectedDuration = (refTokens.length * msPerPhoneme) / 1000;
  if (expectedDuration <= 0) return null;

  const durationRatio = duration / expectedDuration;
  if (durationRatio <= TIMING_DRIFT_DURATION_RATIO) return null;

  const lastPhoneme = phonemes[phonemes.length - 1];
  if (!lastPhoneme) return null;

  const lastPhonemeMs = (lastPhoneme.end - lastPhoneme.start) * 1000;
  if (!Number.isFinite(lastPhonemeMs) || lastPhonemeMs <= 0) return null;

  const lastPhonemeRatio = lastPhonemeMs / msPerPhoneme;
  if (lastPhonemeRatio <= TIMING_DRIFT_LAST_PHONEME_RATIO) return null;

  const id = wordIssueId('timing_drift', word, segmentIndex);
  return {
    ...baseIssue(id, surahNumber, ayahNumber, word.location, word.word, word.start),
    type: 'timing_drift',
    message: `زمن الكلمة ${duration.toFixed(2)}s أطول من المتوقع ${expectedDuration.toFixed(2)}s`,
    severity: 'critical',
    resolved: isWordReviewed(word, id, resolvedIds),
    duration: round(duration, 2),
    expected_duration: round(expectedDuration, 2),
    ms_per_phoneme: round(msPerPhoneme, 1),
    ref: word.ref,
    timing_drift: {
      duration_ratio: round(durationRatio, 2),
      last_phoneme_ms: round(lastPhonemeMs, 1),
      last_phoneme_ratio: round(lastPhonemeRatio, 2),
    },
  };
}

/**
 * Checks the word against its own canonical reference. A single missing
 * phoneme or a single letter difference is not reported; only shortfalls and
 * sequence changes large enough to be direct manual-fix facts are reported.
 */
function referenceIssueForWord(
  word: AlignedWord,
  surahNumber: number,
  ayahNumber: number,
  segmentIndex: number,
  resolvedIds: Set<string>
): ConfidenceIssue | null {
  const refBases = referenceBaseSequence(word.ref ?? '');
  const phonemes = word.phonemes ?? [];
  if (refBases.length === 0 || phonemes.length === 0) return null;

  const deficit = refBases.length - phonemes.length;
  if (deficit >= COVERAGE_SHORTFALL_MIN_DEFICIT) {
    const id = wordIssueId('coverage_shortfall', word, segmentIndex);
    return {
      ...baseIssue(id, surahNumber, ayahNumber, word.location, word.word, word.start),
      type: 'coverage_shortfall',
      message: `الفونيمات أقل من المرجع بـ ${deficit}`,
      severity: 'critical',
      resolved: isWordReviewed(word, id, resolvedIds),
      ref: word.ref,
      coverage_shortfall: {
        attached_phoneme_count: phonemes.length,
        reference_phoneme_count: refBases.length,
        deficit,
      },
    };
  }

  const attachedBases = attachedBaseSequence(phonemes);
  if (attachedBases.length === 0) return null;

  const distance = editDistance(attachedBases, refBases);
  if (distance < REFERENCE_MISMATCH_MIN_DISTANCE) return null;

  const id = wordIssueId('reference_mismatch', word, segmentIndex);
  return {
    ...baseIssue(id, surahNumber, ayahNumber, word.location, word.word, word.start),
    type: 'reference_mismatch',
    message: `تسلسل الفونيمات يختلف عن المرجع بـ ${distance} تعديلات`,
    severity: 'critical',
    resolved: isWordReviewed(word, id, resolvedIds),
    ref: word.ref,
    reference_mismatch: {
      edit_distance: distance,
      reference: refBases.join(''),
      attached: attachedBases.join(''),
    },
  };
}

/**
 * A segment ending before the intro begins cannot belong to the recitation
 * body. This is structural: no text comparison or inferred rule is used.
 */
function extraSegmentIssue(
  segment: AyahSegment,
  surahNumber: number,
  ayahNumber: number,
  introStart: number | undefined,
  resolvedIds: Set<string>
): ConfidenceIssue | null {
  if (introStart === undefined || !Number.isFinite(introStart) || introStart <= 0) return null;
  if (!Number.isFinite(segment.end) || segment.end >= introStart) return null;

  const firstWord = segment.words?.[0];
  const location = firstWord?.location ?? `${surahNumber}:${ayahNumber}:1`;
  const label = segment.words?.map((word) => word.word).join(' ').trim() || `[جزء ${segment.segment}]`;
  const id = `extra_segment_${surahNumber}:${ayahNumber}:${segment.segment}`;

  return {
    ...baseIssue(id, surahNumber, ayahNumber, location, label, segment.start),
    type: 'extra_segment',
    message: `هذا الجزء يسبق بداية السورة`,
    severity: 'critical',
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

/**
 * Audits one surah and returns every confirmed issue in Revise priority order.
 */
export function auditSurah(
  surah: SurahItem,
  resolvedIds: Set<string>
): ConfidenceIssue[] {
  const issues: ConfidenceIssue[] = [];
  const surahNumber = surah.surah_number;
  const msPerPhoneme = deriveMillisecondsPerPhoneme(surah);
  const introStart = surah.intro?.start;

  for (const ayah of surah.ayahs ?? []) {
    for (let segmentIndex = 0; segmentIndex < (ayah.segments ?? []).length; segmentIndex++) {
      const segment = ayah.segments[segmentIndex];

      const extra = extraSegmentIssue(segment, surahNumber, ayah.ayah, introStart, resolvedIds);
      if (extra) issues.push(extra);

      const segmentWords = segment.words ?? [];
      for (let wordIndex = 0; wordIndex < segmentWords.length; wordIndex++) {
        const word = segmentWords[wordIndex];
        const timing = timingIssueForWord(
          word,
          surahNumber,
          ayah.ayah,
          segmentIndex,
          wordIndex === segmentWords.length - 1,
          msPerPhoneme,
          resolvedIds
        );
        if (timing) issues.push(timing);

        const reference = referenceIssueForWord(
          word,
          surahNumber,
          ayah.ayah,
          segmentIndex,
          resolvedIds
        );
        if (reference) issues.push(reference);
      }
    }

    // Missing words: every index in the ayah's canonical range must exist.
    const expectedIndices = canonicalWordIndices(ayah.matched_ref, surahNumber, ayah.ayah);
    if (expectedIndices === null) continue;

    const presentIndices = presentWordIndices(ayah, surahNumber);
    const ayahTimestamp = Number.isFinite(ayah.start) ? ayah.start : 0;

    for (const index of expectedIndices) {
      if (presentIndices.has(index)) continue;

      const location = `${surahNumber}:${ayah.ayah}:${index}`;
      const id = `missing_word_${location}`;
      issues.push({
        ...baseIssue(id, surahNumber, ayah.ayah, location, `[كلمة ${index}]`, ayahTimestamp),
        type: 'missing_word',
        message: `الكلمة رقم (${index}) غير موجودة في النطاق المرجعي للآية ${ayah.ayah}`,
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
