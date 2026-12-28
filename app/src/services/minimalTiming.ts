import type {
  AlignedWord,
  LetterTimingTuple,
  SurahIntro,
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
 * Letters: flat [letterDelta, gapTick, durationTick, ...]
 * Intro:  [s, phraseId, startTick, words]
 */

export const MINIMAL_TICKS_PER_SECOND = 100;

const STANDALONE_SMALL_LETTERS = new Set([
  '\u0670', // ٰ  Superscript Alef (Dagger Alef)
  '\u06E5', // ۥ  Small Waw
  '\u06E6', // ۦ  Small Yeh
  '\u06E7', // ۧ  Small High Yeh
  '\u06E8', // ۨ  Small High Noon
  '\u0654', // ٔ  Hamza Above (on tatweel)
]);
const LETTER_LO_RE = /\p{Lo}/u;

/** True for characters that can hold a letter timing (Lo + standalone small letters). */
export function isLetterChar(ch: string): boolean {
  return LETTER_LO_RE.test(ch) || STANDALONE_SMALL_LETTERS.has(ch);
}

/**
 * Return 0-based code-point offsets of each timable letter in `word`.
 * When `isQpc = true` (KFGQPC Madani Mushaf v4 / `quran-ws/quran-engine`),
 * `أٓ` (U+0623 + U+0653) emits two slots pointing to `أ` so it aligns 1-to-1
 * with `ٔ + ا` in `text_uthmani` across all 277 occurrences (99.9974% exact).
 */
export function letterOffsets(word: string, isQpc = false): number[] {
  const out: number[] = [];
  for (let i = 0; i < word.length; i++) {
    const ch = word[i];
    if (!isLetterChar(ch)) continue;
    // 35:43:9: qpc writes ئ (U+064A + U+0654) for text_uthmani ئ
    if (isQpc && ch === '\u0654' && i > 0 && word[i - 1] === '\u064a') continue;
    out.push(i);
    // 277 words: qpc combines [ٔ + ا] into أٓ (U+0623 + U+0653)
    if (isQpc && ch === '\u0623' && word[i + 1] === '\u0653') {
      out.push(i);
    }
    // 17:7:12: qpc omits small waw ۥ in لِيَسُـُٔواْ (vs لِيَسُـۥٓـُٔوا۟)
    if (isQpc && word === 'لِيَسُـُٔواْ' && ch === 'س') {
      out.push(i);
    }
  }
  return out;
}

type IntroPhraseId = 1 | 2 | 3 | 4;

/** Canonical intro phrases, in the exact Uthmani spelling emitted by the aligner. */
export const INTRO_PHRASES: Record<IntroPhraseId, readonly string[]> = {
  1: ['أَعُوذُ', 'بِٱللَّهِ', 'مِنَ', 'ٱلشَّيْطَـٰنِ', 'ٱلرَّجِيمِ'],
  2: ['اللَّهُ', 'أَكْبَرُ'],
  3: ['سَمِعَ', 'اللَّهُ', 'لِمَنْ', 'حَمِدَهُ'],
  4: ['بِسْمِ', 'ٱللَّهِ', 'ٱلرَّحْمَـٰنِ', 'ٱلرَّحِيمِ'],
};

const INTRO_PHRASE_IDS: readonly IntroPhraseId[] = [1, 2, 3, 4];
const INTRO_LOC_RE = /^intro:(\d+):(\d+)$/;

/** Map unique intro surface forms to `[phraseId, 1-based wordPos]`; ambiguous forms (e.g. "اللَّهُ") are omitted. */
const UNIQUE_INTRO_WORDS: Map<string, { id: IntroPhraseId; pos: number }> = (() => {
  const counts = new Map<string, number>();
  for (const id of INTRO_PHRASE_IDS) {
    for (const token of INTRO_PHRASES[id]) {
      counts.set(token, (counts.get(token) ?? 0) + 1);
    }
  }
  const unique = new Map<string, { id: IntroPhraseId; pos: number }>();
  for (const id of INTRO_PHRASE_IDS) {
    INTRO_PHRASES[id].forEach((token, idx) => {
      if (counts.get(token) === 1) {
        unique.set(token, { id, pos: idx + 1 });
      }
    });
  }
  return unique;
})();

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

/** The aligner's own spelling of an ayah, word by word (Hafs), or null when there is none. */
export function exactAyahWords(surah: number, ayah: number): readonly string[] | null {
  return typeof timingText[`${surah}:${ayah}`] === 'string' ? timingWords(surah, ayah) : null;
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
  raw.forEach((tuple) => {
    if (!Array.isArray(tuple) || tuple.length < 3) {
      fail(`${label}: letter entry must be [charIndex, start, end].`);
    }
    if (!isInteger(tuple[0])) {
      fail(`${label}: letter charIndex ${String(tuple[0])} is outside the word text.`);
    }
  });
  raw.sort((a, b) => a[0] - b[0]);

  const offsets = letterOffsets(word.word, false);
  const charToOrd = new Map<number, number>();
  offsets.forEach((ci, oi) => charToOrd.set(ci, oi));

  const byOrd = new Map<number, [number, number][]>();
  let firstAnchor: [number, number] | null = null;
  let previousChar = -1;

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
    const letterIndex = charToOrd.get(charIndex);
    if (letterIndex === undefined) {
      fail(`${label}: letter charIndex ${String(charIndex)} is not a timable letter offset.`);
    }

    const start = assertFiniteTiming(tuple[1], `${label} letter start`);
    const end = assertFiniteTiming(tuple[2], `${label} letter end`);
    if (end < start) fail(`${label}: letter end must not be before its start.`);

    // Quantization may round a short letter's endpoints to the same tick.
    // Preserve the occurrence with a one-tick duration instead of rejecting it.
    const startTick = ticksOf(start);
    const endTick = ticksOf(end);
    const duration = Math.max(1, endTick - startTick);
    if (firstAnchor === null) firstAnchor = [startTick, duration];
    const bucket = byOrd.get(letterIndex);
    if (bucket) bucket.push([startTick, duration]);
    else byOrd.set(letterIndex, [[startTick, duration]]);
    previousChar = charIndex;
  });

  // Fill silent/assimilated letters (e.g. ٱل, silent ا۟/و) so every letter
  // ordinal 0..N-1 has a timestamp without inventing synthetic boundaries:
  // leading silent letters share the first pronounced letter's [start, dur];
  // internal/trailing silent letters share the preceding letter's [start, dur].
  const filled: [number, number, number][] = [];
  let lastAnchor: [number, number] | null = null;
  for (let ordIdx = 0; ordIdx < offsets.length; ordIdx++) {
    const entries = byOrd.get(ordIdx);
    if (entries && entries.length > 0) {
      for (const [stTick, dur] of entries) {
        filled.push([ordIdx, stTick, dur]);
        lastAnchor = [stTick, dur];
      }
    } else {
      const [stTick, dur] = lastAnchor ?? firstAnchor!;
      filled.push([ordIdx, stTick, dur]);
    }
  }

  const out: number[] = [];
  let previousLetter = 0;
  let previousEnd = 0;
  filled.forEach(([letterIndex, startTick, duration], idx) => {
    const letterDelta = idx === 0 ? letterIndex : letterIndex - previousLetter;
    const gap = idx === 0 ? startTick - wordStart : startTick - previousEnd;
    out.push(letterDelta, gap, duration);
    previousLetter = letterIndex;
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

function introWordRef(
  words: AlignedWord[],
  index: number,
  surahNumber: number,
): { id: IntroPhraseId; pos: number } {
  const word = words[index];
  if (typeof word.word !== 'string' || word.word.length === 0) {
    fail(`Surah ${surahNumber} intro word #${index + 1}: missing word text.`);
  }

  for (const rawTag of [word.location, word.ref]) {
    if (typeof rawTag !== 'string') continue;
    const match = INTRO_LOC_RE.exec(rawTag.trim());
    if (!match) continue;
    const rawPhrase = Number(match[1]);
    const pos = Number(match[2]);
    if (rawPhrase !== 1 && rawPhrase !== 2 && rawPhrase !== 3 && rawPhrase !== 4) {
      fail(`Surah ${surahNumber} intro: unsupported intro phrase id in "${rawTag}".`);
    }
    const phrase = INTRO_PHRASES[rawPhrase];
    if (!isInteger(pos) || pos < 1 || pos > phrase.length) {
      fail(`Surah ${surahNumber} intro: word index ${pos} out of range for phrase ${rawPhrase}.`);
    }
    assertWordText(phrase[pos - 1], word.word, `Surah ${surahNumber} intro (${rawTag})`);
    return { id: rawPhrase, pos };
  }

  const unique = UNIQUE_INTRO_WORDS.get(word.word);
  if (unique) return unique;

  // Ambiguous "اللَّهُ" appears in phrase 2:1 ("اللَّهُ أَكْبَرُ") and 3:2 ("سَمِعَ اللَّهُ لِمَنْ حَمِدَهُ").
  if (word.word === INTRO_PHRASES[2][0]) {
    const prevWord = index > 0 ? words[index - 1].word : undefined;
    const nextWord = index + 1 < words.length ? words[index + 1].word : undefined;
    if (prevWord === INTRO_PHRASES[3][0] || nextWord === INTRO_PHRASES[3][2]) {
      return { id: 3, pos: 2 };
    }
    if (nextWord === INTRO_PHRASES[2][1]) {
      return { id: 2, pos: 1 };
    }
    fail(
      `Surah ${surahNumber} intro: "${word.word}" requires phrase disambiguation ("intro:2:1" or "intro:3:2") ` +
      'when recited without surrounding phrase context.',
    );
  }

  fail(
    `Surah ${surahNumber} intro: "${word.word}" is not one of the four supported intro phrases.`,
  );
}

function encodeIntroWords(surahNumber: number, intro: SurahIntro): MinimalIntro[] {
  const rawWords = intro.words;
  if (!Array.isArray(rawWords) || rawWords.length === 0) {
    fail(
      `Surah ${surahNumber} intro: an intro exists but has no word timings. ` +
      'Minimal export cannot preserve it.',
    );
  }
  rawWords.forEach((word, index) => {
    if (!word || typeof word !== 'object') {
      fail(`Surah ${surahNumber} intro: word #${index + 1} is invalid.`);
    }
  });

  // Intro words are chronological. Sorting a copy keeps the export stable even
  // if an editor left the array slightly out of order.
  const words = [...rawWords].sort((a, b) => {
    const aStart = typeof a.start === 'number' && Number.isFinite(a.start) ? a.start : 0;
    const bStart = typeof b.start === 'number' && Number.isFinite(b.start) ? b.start : 0;
    return aStart - bStart;
  });

  interface IntroRunBuilder {
    id: IntroPhraseId;
    items: { word: AlignedWord; pos: number }[];
  }

  const builders: IntroRunBuilder[] = [];
  let prevPos = 0;

  words.forEach((word, index) => {
    const ref = introWordRef(words, index, surahNumber);
    const current = builders[builders.length - 1];
    // Start a new intro tuple whenever the phrase changes or a repeated/restarted take begins.
    if (!current || ref.id !== current.id || ref.pos <= prevPos) {
      builders.push({ id: ref.id, items: [{ word, pos: ref.pos }] });
    } else {
      current.items.push({ word, pos: ref.pos });
    }
    prevPos = ref.pos;
  });

  return builders.map((run) => {
    const phrase = INTRO_PHRASES[run.id];
    const startTick = ticksOf(
      assertFiniteTiming(run.items[0].word.start, `Surah ${surahNumber} intro start`),
    );
    const encoded = run.items.map(({ word, pos }) => encodeWordTuple(
      word,
      startTick,
      phrase[pos - 1],
      pos,
      `Surah ${surahNumber} intro phrase ${run.id} word ${pos}`,
    ));
    return [surahNumber, run.id, startTick, encoded];
  });
}

function encodeIntroRuns(surah: SurahItem): MinimalIntro[] {
  const maybeMulti = (surah as SurahItem & { intros?: SurahIntro[] }).intros;
  const introObjects: SurahIntro[] = Array.isArray(maybeMulti) && maybeMulti.length > 0
    ? maybeMulti.filter((entry): entry is SurahIntro => entry != null)
    : (surah.intro != null ? [surah.intro] : []);

  const runs: MinimalIntro[] = [];
  for (const intro of introObjects) {
    if (!intro || typeof intro !== 'object') {
      fail(`Surah ${surah.surah_number} intro: intro entry must be an object.`);
    }
    runs.push(...encodeIntroWords(surah.surah_number, intro));
  }
  runs.sort((a, b) => a[2] - b[2]);
  return runs;
}

function surahBlockStartSeconds(surah: SurahItem): number {
  const candidates: number[] = [];
  if (typeof surah.intro?.start === 'number' && Number.isFinite(surah.intro.start)) {
    candidates.push(surah.intro.start);
  }
  for (const word of surah.intro?.words ?? []) {
    if (typeof word?.start === 'number' && Number.isFinite(word.start)) {
      candidates.push(word.start);
    }
  }
  for (const ayah of surah.ayahs ?? []) {
    if (typeof ayah?.start === 'number' && Number.isFinite(ayah.start)) {
      candidates.push(ayah.start);
    }
  }
  return candidates.length > 0 ? Math.min(...candidates) : 0;
}

/** Encodes one or more surahs into the minimal production document, merging duplicate surah blocks. */
export function encodeMinimalTimings(surahs: SurahItem[]): MinimalTimingDocument {
  if (!Array.isArray(surahs) || surahs.length === 0) {
    fail('Minimal timings export requires at least one surah.');
  }

  // Group blocks by surah_number so split/non-contiguous recitations merge cleanly into one surah block.
  const bySurah = new Map<number, { surah: SurahItem; order: number; firstStart: number }[]>();
  surahs.forEach((surah, order) => {
    if (!surah || typeof surah !== 'object') {
      fail('Minimal export encountered an invalid surah entry.');
    }
    const surahNumber = isInteger(surah.surah_number) && surah.surah_number >= 1 && surah.surah_number <= 114
      ? surah.surah_number
      : fail(`Surah ${String(surah.surah_number)} is not a number between 1 and 114.`);
    const ayahs = Array.isArray(surah.ayahs) ? surah.ayahs : [];
    if (ayahs.length === 0) {
      fail(`Surah ${surahNumber} has no ayahs; nothing can be exported for it.`);
    }
    const list = bySurah.get(surahNumber) ?? [];
    list.push({ surah, order, firstStart: surahBlockStartSeconds(surah) });
    bySurah.set(surahNumber, list);
  });

  const surahNumbers = Array.from(bySurah.keys()).sort((a, b) => a - b);

  const intros: MinimalIntro[] = [];
  const blocks = surahNumbers.map((surahNumber) => {
    const group = bySurah.get(surahNumber)!;
    group.sort((a, b) => (a.firstStart - b.firstStart) || (a.order - b.order));

    const surahIntros: MinimalIntro[] = [];
    for (const item of group) {
      surahIntros.push(...encodeIntroRuns(item.surah));
    }
    surahIntros.sort((a, b) => a[2] - b[2]);
    intros.push(...surahIntros);

    const ayahs = group.length === 1
      ? group[0].surah.ayahs
      : group
          .flatMap((item, blockIdx) =>
            item.surah.ayahs.map((ayah, ayahIdx) => ({ ayah, blockIdx, ayahIdx })),
          )
          .sort((a, b) => {
            const aStart = typeof a.ayah?.start === 'number' && Number.isFinite(a.ayah.start) ? a.ayah.start : 0;
            const bStart = typeof b.ayah?.start === 'number' && Number.isFinite(b.ayah.start) ? b.ayah.start : 0;
            return (aStart - bStart) || (a.blockIdx - b.blockIdx) || (a.ayahIdx - b.ayahIdx);
          })
          .map(entry => entry.ayah);

    return {
      s: surahNumber,
      a: ayahs.map(ayah => encodeAyah(surahNumber, ayah)),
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
      fail(`${label}: letters must be a flat array of [letterDelta, gapTick, durationTick] triples.`);
    }
    const offsets = letterOffsets(wordText, false);
    letters = [];
    let previousLetter = 0;
    let previousEnd = 0;
    for (let index = 0; index < flat.length; index += 3) {
      const letterDelta = flat[index];
      const gap = flat[index + 1];
      const letterDuration = flat[index + 2];
      if (!isInteger(letterDelta) || (index > 0 && letterDelta < 0)) {
        fail(`${label}: invalid letter ordinal delta.`);
      }
      if (!isInteger(gap)) fail(`${label}: invalid letter gap.`);
      if (!isInteger(letterDuration) || letterDuration <= 0) {
        fail(`${label}: letter duration must be a positive integer tick.`);
      }

      const letterIndex = index === 0 ? letterDelta : previousLetter + letterDelta;
      if (letterIndex < 0 || letterIndex >= offsets.length) {
        fail(`${label}: letterIndex ${letterIndex} is outside the word letters.`);
      }
      const charIndex = offsets[letterIndex];
      const letterStart = index === 0 ? startTick + gap : previousEnd + gap;
      if (letterStart < 0) fail(`${label}: letter starts before the audio clip.`);
      const letterEnd = letterStart + letterDuration;
      letters.push([charIndex, roundSeconds(letterStart), roundSeconds(letterEnd)]);
      previousLetter = letterIndex;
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
  if (!Array.isArray(rawWords) || rawWords.length === 0) {
    fail(`Surah ${surah} intro phrase ${phraseId}: intro must have at least one word.`);
  }
  const phrase = INTRO_PHRASES[phraseId] as unknown as string[];
  return rawWords.map((raw, index) => {
    const decoded = decodeWord(
      raw,
      surah,
      0,
      phrase,
      startTick,
      `Surah ${surah} intro phrase ${phraseId} word #${index + 1}`,
    );
    return {
      ...decoded.word,
      ref: `intro:${phraseId}:${decoded.position}`,
    };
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
