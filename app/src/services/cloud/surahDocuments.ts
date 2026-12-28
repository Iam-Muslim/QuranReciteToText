/** One surah file: reading it into the studio and writing it back. */
import type { AlignedWord, AyahItem, AyahSegment, SurahItem, SurahStatus } from '../../types/aligner';
import { isRecord } from '../jsonGuards';
import { cleanLetters, cleanPhonemes, exportCanonicalJson, exportPeaksJson } from '../exporters';
import { getSurahMeta } from '../../data/quranMetadata';
import {
  isMissing,
  optionalBoolean,
  optionalNumber,
  optionalString,
  parseAyahNumber,
  parsePeaks,
  parseStatus,
  parseStringArray,
  parseSurahNumber,
  parseWordIndex,
  requireNumber,
  requireString,
} from './values';

export interface ParsedSurahDocument {
  surah: number;
  surahNameArabic?: string;
  surahNameEnglish?: string;
  duration?: number;
  status?: SurahStatus;
  peaks?: number[];
  intro?: SurahItem['intro'];
  ayahs: AyahItem[];
}

function parseWord(value: unknown, surah: number, ayah: number, field: string): AlignedWord {
  if (!isRecord(value)) throw new Error(`${field} must be an object.`);
  const position = parseWordIndex(value.w, `${field}.w`);
  const text = requireString(value.text, `${field}.text`);
  const start = requireNumber(value.start, `${field}.start`);
  const end = requireNumber(value.end, `${field}.end`);
  if (end < start) throw new Error(`${field}.end must not be before start.`);

  const phonemes = cleanPhonemes(value.phonemes);
  const letters = cleanLetters(value.letters, text.length);
  const score = optionalNumber(value.score, `${field}.score`);
  const ref = optionalString(value.ref, `${field}.ref`);
  return {
    word: text,
    location: `${surah}:${ayah}:${position}`,
    ...(ref ? { ref } : {}),
    start,
    end,
    ...(score !== undefined ? { score } : {}),
    ...(phonemes.length > 0 ? { phonemes } : {}),
    ...(letters.length > 0 ? { letters } : {}),
    ...(optionalBoolean(value.is_repetition, `${field}.is_repetition`) === true ? { is_repetition: true } : {}),
  };
}

function parseWordRange(value: unknown): [number, number] | null {
  if (typeof value !== 'string') return null;
  const match = value.trim().match(/^(?:\d+):\d+:(\d+)\s*-\s*(?:\d+:){0,2}(\d+)$/);
  if (!match) return null;
  const from = Number(match[1]);
  const to = Number(match[2]);
  return Number.isInteger(from) && Number.isInteger(to) ? [from, to] : null;
}

/**
 * Phrase blocks exist in two published shapes:
 *  - nested:  { phrase, start, end, words: [...] }
 *  - range:   { phrase, start, end, words_range } with the ayah's flat `words`
 *             (this is what the canonical export and older datasets contain)
 */
function parsePhrase(
  value: unknown,
  index: number,
  surah: number,
  ayah: number,
  field: string,
  flatWords: AlignedWord[] | null,
): AyahSegment {
  if (!isRecord(value)) throw new Error(`${field}[${index}] must be an object.`);
  const start = requireNumber(value.start, `${field}[${index}].start`);
  const end = requireNumber(value.end, `${field}[${index}].end`);

  let words: AlignedWord[];
  if (Array.isArray(value.words)) {
    words = value.words.map((word, wordIndex) =>
      parseWord(word, surah, ayah, `${field}[${index}].words[${wordIndex}]`));
  } else if (flatWords) {
    // Words belong to the ayah; the phrase picks the ones centred inside its
    // window, so a boundary word is never counted by two phrases.
    const tolerance = 0.01;
    words = flatWords.filter(word => {
      const middle = (word.start + word.end) / 2;
      return middle >= start - tolerance && middle <= end + tolerance;
    });
    if (words.length === 0) {
      const range = parseWordRange(value.words_range);
      if (range) {
        words = flatWords.filter(word => {
          const position = Number(word.location.split(':').pop());
          return position >= range[0] && position <= range[1];
        });
      }
    }
  } else {
    throw new Error(`${field}[${index}] has no words; add a words array or an ayah-level words list.`);
  }

  return {
    segment: requireNumber(value.phrase, `${field}[${index}].phrase`),
    start,
    end,
    is_repetition: optionalBoolean(value.is_repetition, `${field}[${index}].is_repetition`),
    words,
  };
}

function parseAyah(value: unknown, index: number, surah: number): AyahItem {
  if (!isRecord(value)) throw new Error(`Cloud ayah ${index + 1} is invalid.`);
  const ayah = parseAyahNumber(value.ayah, `ayahs[${index}].ayah`);
  const start = requireNumber(value.start, `ayahs[${index}].start`);
  const end = requireNumber(value.end, `ayahs[${index}].end`);

  const flatWords = Array.isArray(value.words)
    ? value.words.map((word, wordIndex) =>
      parseWord(word, surah, ayah, `ayahs[${index}].words[${wordIndex}]`))
    : null;

  let segments: AyahSegment[];
  if (Array.isArray(value.phrases) && value.phrases.length > 0) {
    segments = value.phrases
      .map((phrase, phraseIndex) =>
        parsePhrase(phrase, phraseIndex, surah, ayah, `ayahs[${index}].phrases`, flatWords))
      .filter(segment => segment.words.length > 0);
    if (segments.length === 0 && flatWords && flatWords.length > 0) {
      segments = [{ segment: 1, start, end, words: flatWords }];
    }
  } else if (flatWords && flatWords.length > 0) {
    segments = [{ segment: 1, start, end, words: flatWords }];
  } else {
    throw new Error(`Cloud ayah ${ayah} has neither phrases nor words.`);
  }
  if (segments.length === 0) {
    throw new Error(`Cloud ayah ${ayah} has no usable word timings.`);
  }

  const matchedRef = optionalString(value.matched_ref, `ayahs[${index}].matched_ref`);
  return {
    ayah,
    start,
    end,
    ...(matchedRef ? { matched_ref: matchedRef } : {}),
    segments,
    ...(optionalBoolean(value.is_repetition, `ayahs[${index}].is_repetition`) === true ? { is_repetition: true } : {}),
    ...(parseStringArray(value.repeated_ranges, `ayahs[${index}].repeated_ranges`)
      ? { repeated_ranges: parseStringArray(value.repeated_ranges, `ayahs[${index}].repeated_ranges`) }
      : {}),
    ...(parseStringArray(value.repeated_text, `ayahs[${index}].repeated_text`)
      ? { repeated_text: parseStringArray(value.repeated_text, `ayahs[${index}].repeated_text`) }
      : {}),
  };
}

function parseIntro(value: unknown, surah: number): SurahItem['intro'] {
  if (!isRecord(value)) throw new Error('Cloud intro must be an object.');
  // Our own export leaves `words` out when the intro has none.
  const rawWords = isMissing(value.words) ? [] : value.words;
  if (!Array.isArray(rawWords)) throw new Error('Cloud intro.words must be an array.');
  const words = rawWords.map((word, index) => parseWord(word, surah, 0, `intro.words[${index}]`));
  const text = optionalString(value.text, 'intro.text');
  return {
    text: text ?? '',
    start: requireNumber(value.start, 'intro.start'),
    end: requireNumber(value.end, 'intro.end'),
    words,
  };
}

export function normalizeRawAyahsToStudio(rawAyahs: unknown, surahNumber: number): AyahItem[] {
  if (!Array.isArray(rawAyahs)) {
    throw new Error(`Cloud surah ${surahNumber} has no ayahs array.`);
  }
  return rawAyahs.map((ayah, index) => parseAyah(ayah, index, surahNumber));
}

export function parseCloudSurahDocument(raw: unknown, expectedSurah: number): ParsedSurahDocument {
  if (!isRecord(raw)) throw new Error(`Cloud surah ${expectedSurah} JSON must be an object.`);
  const surah = parseSurahNumber(raw.surah, 'surah');
  if (surah !== expectedSurah) {
    throw new Error(`Cloud JSON declares surah ${surah} but ${expectedSurah} was requested.`);
  }

  return {
    surah,
    surahNameArabic: optionalString(raw.surah_name_arabic, 'surah_name_arabic'),
    surahNameEnglish: optionalString(raw.surah_name_english, 'surah_name_english'),
    duration: optionalNumber(raw.duration, 'duration'),
    status: parseStatus(raw.status, 'status'),
    peaks: parsePeaks(raw.peaks),
    intro: isMissing(raw.intro) ? undefined : parseIntro(raw.intro, surah),
    ayahs: normalizeRawAyahsToStudio(raw.ayahs, surah),
  };
}

export function canonicalSurahBlob(surah: SurahItem): Blob {
  return new Blob([exportCanonicalJson(surah, true)], { type: 'application/json' });
}

export function canonicalPeaksBlob(surah: SurahItem): Blob | null {
  const payload = exportPeaksJson(surah, true);
  return payload ? new Blob([payload], { type: 'application/json' }) : null;
}

/** One SurahItem from a parsed cloud document, shared by import and pull. */
export function surahFromDocument(
  document: ParsedSurahDocument,
  surahNumber: number,
  audioUrl: string,
  fallbackStatus?: SurahStatus,
  waveformUrl?: string,
): SurahItem {
  const meta = getSurahMeta(surahNumber);
  return {
    surah_number: surahNumber,
    surah_name_arabic: document.surahNameArabic ?? meta.arabic,
    surah_name_english: document.surahNameEnglish ?? meta.english,
    ...(audioUrl ? { audio_url: audioUrl } : {}),
    ...(waveformUrl && !document.peaks ? { waveform_url: waveformUrl } : {}),
    status: document.status ?? fallbackStatus ?? 'needs_review',
    ...(document.duration !== undefined ? { audio_duration_seconds: document.duration } : {}),
    ...(document.peaks ? { peaks: document.peaks } : {}),
    ...(document.intro ? { intro: document.intro } : {}),
    ayahs: document.ayahs,
  };
}
