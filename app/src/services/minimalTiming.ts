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
  if (location) {
    const match = /^(\d+):(\d+):(\d+)$/.exec(location);
    if (match) {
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
  }
  return fallback;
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
  const raw = Array.isArray(word.letters) ? [...word.letters] : [];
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

    const start = ticksOf(assertFiniteTiming(tuple[1], `${label} letter start`));
    const end = ticksOf(assertFiniteTiming(tuple[2], `${label} letter end`));
    if (end <= start) fail(`${label}: letter end must be after its start.`);

    const duration = Math.max(1, end - start);
    const charDelta = index === 0 ? charIndex : charIndex - previousChar;
    const gap = index === 0 ? start - wordStart : start - previousEnd;
    out.push(charDelta, gap, duration);

    previousChar = charIndex;
    previousEnd = start + duration;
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
  const start = ticksOf(assertFiniteTiming(word.start, `${label} start`));
  const end = ticksOf(assertFiniteTiming(word.end, `${label} end`));
  if (end <= start) fail(`${label}: word end must be after its start.`);

  const letters = encodeLetters(word, label);
  const tuple: MinimalWord = [position, start - baseStartTick, Math.max(1, end - start)];
  if (letters.length > 0) tuple.push(letters);
  return tuple;
}

function encodeAyah(surah: number, ayah: { ayah: number; start: number; segments?: { words?: AlignedWord[] }[] }): MinimalAyah {
  const words = (ayah.segments || []).flatMap(segment => segment.words || []);
  if (words.length === 0) {
    fail(`Surah ${surah} ayah ${ayah.ayah}: cannot export an ayah without words.`);
  }
  const textWords = timingWords(surah, ayah.ayah);
  const startTick = ticksOf(assertFiniteTiming(ayah.start, `Surah ${surah} ayah ${ayah.ayah} start`));

  const encoded = words.map((word, index) => {
    const position = wordIndex(word, index + 1);
    const expected = textWords[position - 1];
    if (expected === undefined) {
      fail(`Surah ${surah} ayah ${ayah.ayah}: word index ${position} is outside the exact timing text.`);
    }
    return encodeWordTuple(
      word,
      startTick,
      expected,
      position,
      `Surah ${surah} ayah ${ayah.ayah} word ${position}`,
    );
  });

  return [ayah.ayah, startTick, encoded];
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
  const words = intro?.words || [];
  if (words.length === 0) return [];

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
  const ordered = [...surahs].sort((a, b) => a.surah_number - b.surah_number);
  const intros: MinimalIntro[] = [];
  const blocks = ordered.map(surah => {
    intros.push(...encodeIntroRuns(surah));
    return {
      s: surah.surah_number,
      a: (surah.ayahs || []).map(ayah => encodeAyah(surah.surah_number, ayah)),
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

function decodeWord(
  raw: unknown,
  surah: number,
  ayah: number,
  textWords: string[],
  baseStartTick: number,
  label: string,
): AlignedWord {
  if (!Array.isArray(raw) || raw.length < 3) {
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
    word: wordText,
    location: `${surah}:${ayah}:${position}`,
    start: roundSeconds(startTick),
    end: roundSeconds(endTick),
    ...(letters ? { letters } : {}),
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
  return rawWords.map((raw, index) => decodeWord(
    raw,
    surah,
    0,
    INTRO_PHRASES[phraseId] as unknown as string[],
    startTick,
    `Surah ${surah} intro phrase ${phraseId} word ${index + 1}`,
  ));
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

  const blocks = value.surahs.map((block, blockIndex) => {
    if (!isObject(block)) {
      fail(`Minimal surah block #${blockIndex + 1} must be an object.`);
    }
    const surahNumber = isInteger(block.s) && block.s >= 1 && block.s <= 114
      ? block.s
      : fail(`Minimal surah block #${blockIndex + 1} has no valid "s".`);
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
      const words = rawWords.map((rawWord, wordIndex) => decodeWord(
        rawWord,
        surahNumber,
        ayahNumber,
        textWords,
        startTick,
        `Surah ${surahNumber} ayah ${ayahNumber} word #${wordIndex + 1}`,
      ));
      return {
        ayah: ayahNumber,
        start: roundSeconds(startTick),
        words,
      };
    });

    const introList = introWordsBySurah.get(surahNumber);
    let intro: Record<string, unknown> | undefined;
    if (introList && introList.length > 0) {
      const sorted = [...introList].sort((a, b) => a.word.start - b.word.start || a.order - b.order);
      const words = sorted.map(item => item.word);
      intro = {
        start: words[0].start,
        end: words[words.length - 1].end,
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
