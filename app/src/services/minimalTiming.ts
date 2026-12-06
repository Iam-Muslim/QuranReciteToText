import type {
  AlignedWord,
  LetterTimingTuple,
  SurahItem,
} from '../types/aligner';
import timingTextRaw from '../data/timingText.json?raw';

/**
 * Minimal production timing format.
 *
 * The exported JSON contains no text, phonemes, scores, provenance, or other
 * display metadata. Every word and letter occurrence is preserved in ordered
 * arrays. The app hydrates word text from the exact Uthmani text used by the
 * aligner, which is required because letter `charIndex` values are offsets into
 * that exact string.
 *
 * Timing unit: integer ticks of 10 ms (100 ticks = 1 s). The unit is part of
 * this format, not a per-file field.
 *
 * Shape:
 *   { surahs: [{ s, a: [[ayah, startTick, words], ...] }], intros?: [...] }
 *
 * Word:   [w, offsetTick, durationTick, letters?]
 * Letters: flat [charDelta, gapTick, durationTick, ...]
 * Intro:  [s, phraseId, startTick, words]
 */

export const MINIMAL_TICKS_PER_SECOND = 100;

type IntroPhraseId = 1 | 2 | 3 | 4;

/** Canonical intro phrases, in the exact Uthmani spelling emitted by the aligner. */
export const INTRO_PHRASES: Record<IntroPhraseId, readonly string[]> = {
  1: ['أَعُوذُ', 'بِٱللَّهِ', 'مِنَ', 'ٱلشَّيْطَـٰنِ', 'ٱلرَّجِيمِ'],
  2: ['اللَّهُ', 'أَكْبَرُ'],
  3: ['سَمِعَ', 'اللَّهُ', 'لِمَنْ', 'حَمِدَهُ'],
  4: ['بِسْمِ', 'ٱللَّهِ', 'ٱلرَّحْمَـٰنِ', 'ٱلرَّحِيمِ'],
};

type MinimalWord = [number, number, number, number[]?];
type MinimalAyah = [number, number, MinimalWord[]];
export type MinimalIntro = [number, IntroPhraseId, number, MinimalWord[]];

export interface MinimalSurah {
  s: number;
  a: MinimalAyah[];
}

export interface MinimalTimingDocument {
  surahs: MinimalSurah[];
  intros?: MinimalIntro[];
}

const timingText = JSON.parse(timingTextRaw) as Record<string, string>;
const timingWordsCache = new Map<string, string[]>();

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value);
}

function fail(message: string): never {
  throw new Error(message);
}

function roundSeconds(ticks: number): number {
  return Number((ticks / MINIMAL_TICKS_PER_SECOND).toFixed(3));
}

function ticksOf(seconds: number): number {
  return Math.round(seconds * MINIMAL_TICKS_PER_SECOND);
}

function timingWords(surah: number, ayah: number): string[] {
  const key = `${surah}:${ayah}`;
  const cached = timingWordsCache.get(key);
  if (cached) return cached;
  const raw = timingText[key];
  if (typeof raw !== 'string' || raw.length === 0) {
    fail(`No exact timing text is bundled for ${key}.`);
  }
  const words = raw.trim().split(/\s+/);
  if (words.some(word => word.length === 0)) {
    fail(`Exact timing text for ${key} contains an empty word.`);
  }
  timingWordsCache.set(key, words);
  return words;
}

function wordIndex(
  word: AlignedWord,
  surah: number,
  ayah: number,
  fallback: number,
  label: string,
): number {
  const location = typeof word.location === 'string' ? word.location.trim() : '';
  if (!location) return fallback;
  const match = /^(\d+):(\d+):(\d+)$/.exec(location);
  if (!match) {
    fail(`${label}: location "${location}" must be surah:ayah:word.`);
  }
  const locationSurah = Number(match[1]);
  const locationAyah = Number(match[2]);
  const position = Number(match[3]);
  if (locationSurah !== surah || locationAyah !== ayah) {
    fail(`${label}: location "${location}" does not belong to surah ${surah} ayah ${ayah}.`);
  }
  if (!isInteger(position) || position < 1) {
    fail(`${label}: location "${location}" has no valid word index.`);
  }
  return position;
}

function assertFiniteTiming(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    fail(`${label}: timing must be a finite non-negative number.`);
  }
  return value;
}

function assertWordText(expected: string, actual: string, label: string): void {
  if (expected !== actual) {
    fail(
      `${label}: word text "${actual}" does not match the bundled aligner timing text ` +
      `"${expected}". Minimal export cannot preserve letter indices for this word.`,
    );
  }
}

function encodeLetters(word: AlignedWord, label: string): number[] {
  const source = word.letters;
  if (source !== undefined && source !== null && !Array.isArray(source)) {
    fail(`${label}: letters must be an array of [charIndex, start, end] tuples.`);
  }
  const raw = Array.isArray(source) ? [...source] : [];
  if (raw.length === 0) return [];

  const wordStart = ticksOf(assertFiniteTiming(word.start, `${label} start`));
  raw.sort((a, b) => a[0] - b[0]);

  const out: number[] = [];
  let previousChar = 0;
  let previousEnd = 0;

  raw.forEach((tuple, index) => {
    if (!Array.isArray(tuple) || tuple.length < 3) {
      fail(`${label}: letter entry must be [charIndex, start, end].`);
    }
    const charIndex = tuple[0];
    if (!isInteger(charIndex) || charIndex < 0 || charIndex >= word.word.length) {
      fail(`${label}: letter charIndex ${String(charIndex)} is outside the word text.`);
    }
    if (index > 0 && charIndex < previousChar) {
      fail(`${label}: letters must be ordered by charIndex.`);
    }

    const start = assertFiniteTiming(tuple[1], `${label} letter start`);
    const end = assertFiniteTiming(tuple[2], `${label} letter end`);
    if (end <= start) fail(`${label}: letter end must be after its start.`);

    // Quantization may round a short letter's endpoints to the same tick.
    // Preserve the occurrence with a one-tick duration instead of rejecting it.
    const startTick = ticksOf(start);
    const endTick = ticksOf(end);
    const duration = Math.max(1, endTick - startTick);
    const charDelta = index === 0 ? charIndex : charIndex - previousChar;
    const gap = index === 0 ? startTick - wordStart : startTick - previousEnd;
    out.push(charDelta, gap, duration);

    previousChar = charIndex;
    previousEnd = startTick + duration;
  });

  return out;
}

function encodeWordTuple(
  word: AlignedWord,
  baseStartTick: number,
  expectedText: string,
  position: number,
  label: string,
): MinimalWord {
  assertWordText(expectedText, word.word, label);
  const start = assertFiniteTiming(word.start, `${label} start`);
  const end = assertFiniteTiming(word.end, `${label} end`);
  if (end <= start) fail(`${label}: word end must be after its start.`);

  const letters = encodeLetters(word, label);
  const startTick = ticksOf(start);
  const endTick = ticksOf(end);
  const tuple: MinimalWord = [position, startTick - baseStartTick, Math.max(1, endTick - startTick)];
  if (letters.length > 0) tuple.push(letters);
  return tuple;
}

function encodeAyah(surah: number, ayah: { ayah: number; start: number; segments?: { words?: AlignedWord[] }[] }): MinimalAyah {
  if (!ayah || typeof ayah !== 'object') {
    fail(`Surah ${surah}: cannot export an invalid ayah entry.`);
  }
  const ayahNumber = isInteger(ayah.ayah) && ayah.ayah >= 1
    ? ayah.ayah
    : fail(`Surah ${surah}: cannot export an ayah without a valid ayah number.`);
  const segments = Array.isArray(ayah.segments) ? ayah.segments : [];
  const words: AlignedWord[] = [];
  segments.forEach((segment, index) => {
    if (!segment || typeof segment !== 'object') {
      fail(`Surah ${surah} ayah ${ayahNumber}: segment #${index + 1} is invalid.`);
    }
    if (segment.words !== undefined && !Array.isArray(segment.words)) {
      fail(`Surah ${surah} ayah ${ayahNumber}: segment #${index + 1} has invalid words.`);
    }
    if (Array.isArray(segment.words)) words.push(...segment.words);
  });
  if (words.length === 0) {
    fail(`Surah ${surah} ayah ${ayahNumber}: cannot export an ayah without words.`);
  }
  const textWords = timingWords(surah, ayahNumber);
  const startTick = ticksOf(assertFiniteTiming(ayah.start, `Surah ${surah} ayah ${ayahNumber} start`));

  const encoded = words.map((word, index) => {
    if (!word || typeof word !== 'object') {
      fail(`Surah ${surah} ayah ${ayahNumber}: word #${index + 1} is invalid.`);
    }
    const position = wordIndex(
      word,
      surah,
      ayahNumber,
      index + 1,
      `Surah ${surah} ayah ${ayahNumber} word #${index + 1}`,
    );
    const expected = textWords[position - 1];
    if (expected === undefined) {
      fail(`Surah ${surah} ayah ${ayahNumber}: word index ${position} is outside the exact timing text.`);
    }
    return encodeWordTuple(
      word,
      startTick,
      expected,
      position,
      `Surah ${surah} ayah ${ayahNumber} word ${position}`,
    );
  });

  return [ayahNumber, startTick, encoded];
}

function matchIntroPhrase(words: AlignedWord[], start: number): { id: IntroPhraseId; length: number } | null {
  for (const id of [1, 2, 3, 4] as const) {
    const phrase = INTRO_PHRASES[id];
    if (start + phrase.length > words.length) continue;
    let matches = true;
    for (let offset = 0; offset < phrase.length; offset++) {
      if (words[start + offset].word !== phrase[offset]) {
        matches = false;
        break;
      }
    }
    if (matches) return { id, length: phrase.length };
  }
  return null;
}

function encodeIntroRuns(surah: SurahItem): MinimalIntro[] {
  const intro = surah.intro;
  if (intro == null) return [];
  const rawWords = intro.words;
  if (!Array.isArray(rawWords) || rawWords.length === 0) {
    fail(
      `Surah ${surah.surah_number} intro: an intro exists but has no word timings. ` +
      'Minimal export cannot preserve it.',
    );
  }
  rawWords.forEach((word, index) => {
    if (!word || typeof word !== 'object') {
      fail(`Surah ${surah.surah_number} intro: word #${index + 1} is invalid.`);
    }
  });

  // Intro words are chronological. Sorting a copy keeps the export stable even
  // if an editor left the array slightly out of order.
  const words = [...rawWords].sort((a, b) => {
    const aStart = typeof a.start === 'number' && Number.isFinite(a.start) ? a.start : 0;
    const bStart = typeof b.start === 'number' && Number.isFinite(b.start) ? b.start : 0;
    return aStart - bStart;
  });

  const runs: MinimalIntro[] = [];
  let index = 0;
  while (index < words.length) {
    const match = matchIntroPhrase(words, index);
    if (!match) {
      fail(
        `Surah ${surah.surah_number} intro: "${words[index].word}" is not one of the four supported intro phrases.`,
      );
    }
    const phrase = INTRO_PHRASES[match.id];
    const runWords = words.slice(index, index + match.length);
    if (runWords.length !== phrase.length) {
      fail(`Surah ${surah.surah_number} intro: incomplete phrase ${match.id}.`);
    }

    const startTick = ticksOf(assertFiniteTiming(runWords[0].start, `Surah ${surah.surah_number} intro start`));
    const encoded = runWords.map((word, wordIndex) => encodeWordTuple(
      word,
      startTick,
      phrase[wordIndex],
      wordIndex + 1,
      `Surah ${surah.surah_number} intro phrase ${match.id} word ${wordIndex + 1}`,
    ));
    runs.push([surah.surah_number, match.id, startTick, encoded]);
    index += match.length;
  }
  return runs;
}

/** Encodes one or more surahs into the minimal production document. */
export function encodeMinimalTimings(surahs: SurahItem[]): MinimalTimingDocument {
  if (!Array.isArray(surahs) || surahs.length === 0) {
    fail('Minimal timings export requires at least one surah.');
  }

  // Validate every block before sorting or encoding, so a malformed entry can
  // never surface as an incidental TypeError or hide a duplicate.
  const seenSurahs = new Set<number>();
  const ordered: SurahItem[] = [];
  for (const surah of surahs) {
    if (!surah || typeof surah !== 'object') {
      fail('Minimal export encountered an invalid surah entry.');
    }
    const surahNumber = isInteger(surah.surah_number) && surah.surah_number >= 1 && surah.surah_number <= 114
      ? surah.surah_number
      : fail(`Surah ${String(surah.surah_number)} is not a number between 1 and 114.`);
    if (seenSurahs.has(surahNumber)) {
      fail(`Duplicate surah block ${surahNumber}: a minimal document may contain each surah once.`);
    }
    seenSurahs.add(surahNumber);

    const ayahs = Array.isArray(surah.ayahs) ? surah.ayahs : [];
    if (ayahs.length === 0) {
      fail(`Surah ${surahNumber} has no ayahs; nothing can be exported for it.`);
    }
    ordered.push(surah);
  }
  ordered.sort((a, b) => a.surah_number - b.surah_number);

  const intros: MinimalIntro[] = [];
  const blocks = ordered.map(surah => {
    intros.push(...encodeIntroRuns(surah));
    return {
      s: surah.surah_number,
      a: surah.ayahs.map(ayah => encodeAyah(surah.surah_number, ayah)),
    };
  });

  const document: MinimalTimingDocument = { surahs: blocks };
  if (intros.length > 0) document.intros = intros;
  return document;
}

/** True only for the array-based minimal document. Canonical aligner output has surah/ayahs. */
export function isMinimalTimingsDocument(value: unknown): boolean {
  if (!isObject(value) || !Array.isArray(value.surahs) || value.surahs.length === 0) return false;
  return value.surahs.every(block =>
    isObject(block) &&
    isInteger(block.s) &&
    Array.isArray(block.a) &&
    block.surah === undefined &&
    block.ayahs === undefined,
  );
}

interface DecodedWord {
  word: AlignedWord;
  position: number;
}

function decodeWord(
  raw: unknown,
  surah: number,
  ayah: number,
  textWords: string[],
  baseStartTick: number,
  label: string,
): DecodedWord {
  if (!Array.isArray(raw) || (raw.length !== 3 && raw.length !== 4)) {
    fail(`${label}: word must be [w, offsetTick, durationTick, letters?].`);
  }
  const position = raw[0];
  if (!isInteger(position) || position < 1 || position > textWords.length) {
    fail(`${label}: word index ${String(position)} is outside the exact timing text.`);
  }
  const offset = raw[1];
  const duration = raw[2];
  if (!isInteger(offset)) fail(`${label}: word offset must be an integer tick.`);
  if (!isInteger(duration) || duration <= 0) fail(`${label}: word duration must be a positive integer tick.`);

  const startTick = baseStartTick + offset;
  if (startTick < 0) fail(`${label}: word starts before the audio clip.`);
  const endTick = startTick + duration;
  const wordText = textWords[position - 1];

  let letters: LetterTimingTuple[] | undefined;
  if (raw[3] !== undefined) {
    const flat = raw[3];
    if (!Array.isArray(flat) || flat.length === 0 || flat.length % 3 !== 0) {
      fail(`${label}: letters must be a flat array of [charDelta, gapTick, durationTick] triples.`);
    }
    letters = [];
    let previousChar = 0;
    let previousEnd = 0;
    for (let index = 0; index < flat.length; index += 3) {
      const charDelta = flat[index];
      const gap = flat[index + 1];
      const letterDuration = flat[index + 2];
      if (!isInteger(charDelta) || (index > 0 && charDelta < 0)) {
        fail(`${label}: invalid letter char delta.`);
      }
      if (!isInteger(gap)) fail(`${label}: invalid letter gap.`);
      if (!isInteger(letterDuration) || letterDuration <= 0) {
        fail(`${label}: letter duration must be a positive integer tick.`);
      }

      const charIndex = index === 0 ? charDelta : previousChar + charDelta;
      if (charIndex < 0 || charIndex >= wordText.length) {
        fail(`${label}: letter charIndex ${charIndex} is outside the word text.`);
      }
      const letterStart = index === 0 ? startTick + gap : previousEnd + gap;
      if (letterStart < 0) fail(`${label}: letter starts before the audio clip.`);
      const letterEnd = letterStart + letterDuration;
      letters.push([charIndex, roundSeconds(letterStart), roundSeconds(letterEnd)]);
      previousChar = charIndex;
      previousEnd = letterEnd;
    }
  }

  return {
    word: {
      word: wordText,
      location: `${surah}:${ayah}:${position}`,
      start: roundSeconds(startTick),
      end: roundSeconds(endTick),
      ...(letters ? { letters } : {}),
    },
    position,
  };
}

function decodeIntroWords(
  rawWords: unknown,
  surah: number,
  phraseId: IntroPhraseId,
  startTick: number,
): AlignedWord[] {
  if (!Array.isArray(rawWords) || rawWords.length !== INTRO_PHRASES[phraseId].length) {
    fail(`Surah ${surah} intro phrase ${phraseId}: expected ${INTRO_PHRASES[phraseId].length} words.`);
  }
  return rawWords.map((raw, index) => {
    if (!Array.isArray(raw) || raw[0] !== index + 1) {
      fail(`Surah ${surah} intro phrase ${phraseId}: word ${index + 1} must have w=${index + 1}.`);
    }
    return decodeWord(
      raw,
      surah,
      0,
      INTRO_PHRASES[phraseId] as unknown as string[],
      startTick,
      `Surah ${surah} intro phrase ${phraseId} word ${index + 1}`,
    ).word;
  });
}

function splitRepeatedTakes(decoded: DecodedWord[]): AlignedWord[][] {
  const takes: AlignedWord[][] = [];
  let current: AlignedWord[] = [];
  let previousPosition = 0;
  for (const item of decoded) {
    // A repeated take restarts from an earlier (or the same) canonical word.
    // The minimal format stores occurrences in order, so this is enough to
    // recover the segment labels the app displays without adding bytes.
    if (current.length > 0 && item.position <= previousPosition) {
      takes.push(current);
      current = [];
    }
    current.push(item.word);
    previousPosition = item.position;
  }
  if (current.length > 0) takes.push(current);
  return takes;
}

/** Converts a minimal document into canonical-shaped data for the existing ingest pipeline. */
export function minimalTimingsToCanonical(value: unknown): unknown {
  if (!isObject(value) || !Array.isArray(value.surahs) || value.surahs.length === 0) {
    fail('Minimal timings JSON must contain a non-empty "surahs" array.');
  }

  const introWordsBySurah = new Map<number, { word: AlignedWord; order: number }[]>();
  let introOrder = 0;

  if (value.intros !== undefined) {
    if (!Array.isArray(value.intros)) fail('Minimal timings "intros" must be an array.');
    for (const rawIntro of value.intros) {
      if (!Array.isArray(rawIntro) || rawIntro.length !== 4) {
        fail('Minimal intro must be [s, phraseId, startTick, words].');
      }
      const [rawSurah, rawPhraseId, rawStart] = rawIntro;
      if (!isInteger(rawSurah) || rawSurah < 1 || rawSurah > 114) {
        fail('Minimal intro surah must be an integer between 1 and 114.');
      }
      if (rawPhraseId !== 1 && rawPhraseId !== 2 && rawPhraseId !== 3 && rawPhraseId !== 4) {
        fail(`Minimal intro phraseId ${String(rawPhraseId)} is not one of 1..4.`);
      }
      if (!isInteger(rawStart) || rawStart < 0) {
        fail('Minimal intro start must be a non-negative integer tick.');
      }
      const words = decodeIntroWords(rawIntro[3], rawSurah, rawPhraseId, rawStart);
      const list = introWordsBySurah.get(rawSurah) || [];
      for (const word of words) list.push({ word, order: introOrder++ });
      introWordsBySurah.set(rawSurah, list);
    }
  }

  const seenSurahs = new Set<number>();
  const blocks = value.surahs.map((block, blockIndex) => {
    if (!isObject(block)) {
      fail(`Minimal surah block #${blockIndex + 1} must be an object.`);
    }
    const surahNumber = isInteger(block.s) && block.s >= 1 && block.s <= 114
      ? block.s
      : fail(`Minimal surah block #${blockIndex + 1} has no valid "s".`);
    if (seenSurahs.has(surahNumber)) {
      fail(`Minimal timings contain duplicate surah block ${surahNumber}.`);
    }
    seenSurahs.add(surahNumber);
    if (!Array.isArray(block.a) || block.a.length === 0) {
      fail(`Minimal surah ${surahNumber} has no ayahs.`);
    }
    const rawAyahs = block.a;

    const ayahs = rawAyahs.map((rawAyah, ayahIndex) => {
      if (!Array.isArray(rawAyah) || rawAyah.length !== 3) {
        fail(`Minimal surah ${surahNumber} ayah #${ayahIndex + 1} must be [ayah, startTick, words].`);
      }
      const [rawAyahNumber, rawStart, rawWords] = rawAyah;
      const ayahNumber = isInteger(rawAyahNumber) && rawAyahNumber >= 1
        ? rawAyahNumber
        : fail(`Minimal surah ${surahNumber} ayah #${ayahIndex + 1} has no valid ayah number.`);
      const startTick = isInteger(rawStart) && rawStart >= 0
        ? rawStart
        : fail(`Minimal surah ${surahNumber} ayah ${ayahNumber} start must be a non-negative integer tick.`);
      if (!Array.isArray(rawWords) || rawWords.length === 0) {
        fail(`Minimal surah ${surahNumber} ayah ${ayahNumber} has no words.`);
      }
      const textWords = timingWords(surahNumber, ayahNumber);
      const decodedWords = rawWords.map((rawWord, wordIndex) => decodeWord(
        rawWord,
        surahNumber,
        ayahNumber,
        textWords,
        startTick,
        `Surah ${surahNumber} ayah ${ayahNumber} word #${wordIndex + 1}`,
      ));
      const takes = splitRepeatedTakes(decodedWords);
      const segmentBlocks = takes.map((words, takeIndex) => ({
        segment: takeIndex + 1,
        start: Math.min(...words.map(word => word.start)),
        end: Math.max(...words.map(word => word.end)),
        transcribed_text: words.map(word => word.word).join(' '),
        ...(takeIndex > 0 ? { is_repetition: true } : {}),
        words,
      }));
      return {
        ayah: ayahNumber,
        start: roundSeconds(startTick),
        ...(segmentBlocks.length > 1
          ? { segments: segmentBlocks }
          : { words: segmentBlocks[0].words }),
      };
    });

    const introList = introWordsBySurah.get(surahNumber);
    let intro: Record<string, unknown> | undefined;
    if (introList && introList.length > 0) {
      const sorted = [...introList].sort((a, b) => a.word.start - b.word.start || a.order - b.order);
      const words = sorted.map(item => item.word);
      intro = {
        start: Math.min(...words.map(word => word.start)),
        end: Math.max(...words.map(word => word.end)),
        text: words.map(word => word.word).join(' '),
        words,
      };
    }

    return {
      surah: surahNumber,
      ...(intro ? { intro } : {}),
      ayahs,
    };
  });

  for (const surah of introWordsBySurah.keys()) {
    if (!blocks.some(block => block.surah === surah)) {
      fail(`Minimal intro references surah ${surah}, but that surah block is missing.`);
    }
  }

  return { surahs: blocks };
}
