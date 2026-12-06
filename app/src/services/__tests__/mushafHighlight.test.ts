import { describe, it, expect, beforeEach } from 'vitest';
import { getCanonicalAyahWords, resolveWordDomTarget, wordDomKey } from '../mushafHighlight';
import {
  activeLetterTiming,
  buildWordLetterSpans,
  getTimedLetterChips,
  hasTimedLetterTimings,
} from '../arabicText';
import { buildLetterDisplaySlices } from '../letterHighlight';
import { projectStore } from '../projectStore';
import type { AlignedWord, AyahItem, LetterTimingTuple } from '../../types/aligner';

function makeWord(location: string, start: number, end: number, isRep = false): AlignedWord {
  return {
    word: 'قل',
    location,
    start,
    end,
    score: 0.99,
    is_repetition: isRep,
  };
}

describe('Mushaf word highlighting on repetitions', () => {
  const firstOccurrence = makeWord('112:1:1', 1.0, 1.5, false);
  const secondWord = makeWord('112:1:2', 1.5, 2.0, false);
  const repeatedFirst = makeWord('112:1:1', 3.0, 3.5, true);
  const repeatedSecond = makeWord('112:1:2', 3.5, 4.0, true);

  const ayahWithRepeat: AyahItem = {
    ayah: 1,
    start: 1.0,
    end: 4.0,
    segments: [
      { segment: 1, start: 1.0, end: 2.0, words: [firstOccurrence, secondWord] },
      { segment: 2, start: 3.0, end: 4.0, is_repetition: true, words: [repeatedFirst, repeatedSecond] },
    ],
  };

  beforeEach(() => {
    projectStore.project.surahs = [
      {
        surah_number: 112,
        surah_name_arabic: 'الإخلاص',
        surah_name_english: 'Al-Ikhlas',
        status: 'aligned',
        audio_url: '',
        audio_duration_seconds: 5,
        ayahs: [ayahWithRepeat],
      },
    ];
    projectStore.activeSurahNumber.value = 112;
  });

  it('resolves repeated occurrences to the same canonical DOM id in mushaf_page and ayah_studio', () => {
    expect(getCanonicalAyahWords(ayahWithRepeat).map((w) => w.location)).toEqual([
      '112:1:1',
      '112:1:2',
    ]);

    expect(resolveWordDomTarget('mushaf_page', firstOccurrence)).toEqual({
      kind: 'id',
      value: 'word_el_112:1:1',
    });
    expect(resolveWordDomTarget('mushaf_page', repeatedFirst)).toEqual({
      kind: 'id',
      value: 'word_el_112:1:1',
    });

    expect(resolveWordDomTarget('ayah_studio', firstOccurrence)).toEqual({
      kind: 'id',
      value: 'verse_word_el_112:1:1',
    });
    expect(resolveWordDomTarget('ayah_studio', repeatedFirst)).toEqual({
      kind: 'id',
      value: 'verse_word_el_112:1:1',
    });
  });

  it('keeps distinct per-occurrence targets in phoneme_inspector', () => {
    expect(wordDomKey(firstOccurrence)).toBe('112:1:1#1.000');
    expect(wordDomKey(repeatedFirst)).toBe('112:1:1#3.000');

    expect(resolveWordDomTarget('phoneme_inspector', firstOccurrence)).toEqual({
      kind: 'phAttr',
      value: '112:1:1#1.000',
    });
    expect(resolveWordDomTarget('phoneme_inspector', repeatedFirst)).toEqual({
      kind: 'phAttr',
      value: '112:1:1#3.000',
    });
  });

  it('re-highlights the canonical mushaf word when playhead enters the repeated segment', () => {
    projectStore.updateCurrentTime(1.2, true);
    const activeFirst = projectStore.currentWordAtPlayhead.value;
    expect(activeFirst?.start).toBe(1.0);
    expect(resolveWordDomTarget('mushaf_page', activeFirst!)).toEqual({
      kind: 'id',
      value: 'word_el_112:1:1',
    });

    projectStore.updateCurrentTime(1.7, true);
    expect(projectStore.currentWordAtPlayhead.value?.location).toBe('112:1:2');

    projectStore.updateCurrentTime(3.2, true);
    const activeRepeat = projectStore.currentWordAtPlayhead.value;
    expect(activeRepeat?.start).toBe(3.0);
    expect(activeRepeat?.is_repetition).toBe(true);
    expect(resolveWordDomTarget('mushaf_page', activeRepeat!)).toEqual({
      kind: 'id',
      value: 'word_el_112:1:1',
    });
  });

  it('resolves letter_inspector per-occurrence DOM target and builds Uthmani letter spans cleanly', () => {
    expect(resolveWordDomTarget('letter_inspector', firstOccurrence)).toEqual({
      kind: 'phAttr',
      value: '112:1:1#1.000',
    });

    const rahman = 'الرَّحْمَٰنِ';
    const daggerIdx = rahman.indexOf('\u0670');
    const spans = buildWordLetterSpans(rahman, [
      [1, 0.1, 0.25],
      [daggerIdx, 0.6, 0.9],
    ]);
    expect(spans[0].text).toBe('ا');
    expect(spans[0].start).toBeNull();
    expect(spans.some(s => s.charIndex === 1 && s.start === 0.1 && s.end === 0.25)).toBe(true);
    const daggerSpan = spans.find(s => s.charIndex === daggerIdx);
    expect(daggerSpan?.start).toBe(0.6);
    expect(daggerSpan?.chipLabel).toBe('\u0640\u0670');

    const chips = getTimedLetterChips(rahman, [
      [1, 0.1, 0.25],
      [daggerIdx, 0.6, 0.9],
    ]);
    expect(chips).toHaveLength(2);
  });
});

describe('activeLetterTiming', () => {
  const letters: LetterTimingTuple[] = [
    [1, 0.10, 0.20],
    [3, 0.25, 0.40],
  ];

  it('selects the letter whose span contains the playhead', () => {
    expect(activeLetterTiming(letters, 0.15)?.[0]).toBe(1);
    expect(activeLetterTiming(letters, 0.30)?.[0]).toBe(3);
  });

  it('treats both ends as inclusive', () => {
    expect(activeLetterTiming(letters, 0.10)?.[0]).toBe(1);
    expect(activeLetterTiming(letters, 0.20)?.[0]).toBe(1);
    expect(activeLetterTiming(letters, 0.40)?.[0]).toBe(3);
  });

  it('returns null before the first letter, after the last, and in an untimed gap', () => {
    expect(activeLetterTiming(letters, 0.05)).toBeNull();
    expect(activeLetterTiming(letters, 0.225)).toBeNull();
    expect(activeLetterTiming(letters, 0.50)).toBeNull();
  });

  it('prefers the later letter at a shared boundary', () => {
    const adjacent: LetterTimingTuple[] = [
      [1, 0.0, 0.5],
      [2, 0.5, 0.8],
    ];
    expect(activeLetterTiming(adjacent, 0.5)?.[0]).toBe(2);
  });

  it('ignores malformed tuples and missing timing data', () => {
    const messy = [
      [1, 0.0, 0.2],
      [2, 0.4, 0.4],
      [-1, 0.1, 0.2],
      ['3', 0.1, 0.2],
      [4, Number.NaN, 0.5],
    ] as unknown as LetterTimingTuple[];
    expect(activeLetterTiming(messy, 0.1)?.[0]).toBe(1);
    expect(activeLetterTiming(messy, 0.3)).toBeNull();
    expect(activeLetterTiming(undefined, 0.1)).toBeNull();
    expect(activeLetterTiming([], 0.1)).toBeNull();
  });

  it('detects usable letter timings without building spans', () => {
    expect(hasTimedLetterTimings(letters)).toBe(true);
    expect(hasTimedLetterTimings([[1, 0.2, 0.1]] as LetterTimingTuple[])).toBe(false);
    expect(hasTimedLetterTimings(undefined)).toBe(false);
  });
});

describe('buildLetterDisplaySlices', () => {
  it('expands the timed dagger alef in الكافرون to its whole visual cluster', () => {
    // Raw: ٱ ل ْ ك َ ـ ٰ ف ِ ر ُ و ن َ
    // The dagger alef is a zero-advance combining mark at raw index 6. Its
    // timing must paint the stretched base letter too (raw 3..7 = كَـٰ), not
    // just the invisible mark.
    const word = 'ٱلْكَـٰفِرُونَ';
    const letters: LetterTimingTuple[] = [
      [1, 23.105, 23.265],
      [3, 23.265, 23.425],
      [6, 23.425, 23.585],
      [7, 23.585, 23.825],
      [9, 23.825, 24.025],
      [11, 24.025, 24.225],
      [12, 24.225, 24.545],
    ];

    const slices = buildLetterDisplaySlices(word, letters);
    expect(slices.find(slice => slice.charIndex === 6)).toMatchObject({
      displayStart: 3,
      displayLength: 4,
      start: 23.425,
      end: 23.585,
    });
    // The base letter's own slice is never enlarged by the mark's expansion.
    expect(slices.find(slice => slice.charIndex === 3)).toMatchObject({
      displayStart: 3,
      displayLength: 2,
    });
  });

  it('expands a timed mark without tatweel back to its base letter only', () => {
    // Raw: ب َ س ْ م ِ — the fatha at index 1 paints بَ (raw 0..2).
    const slices = buildLetterDisplaySlices('بَسْمِ', [[1, 0.1, 0.2]]);
    expect(slices).toEqual([
      expect.objectContaining({ charIndex: 1, displayStart: 0, displayLength: 2 }),
    ]);
  });

  it('walks past dropped marks back to the visible base letter', () => {
    // The ZWSP at raw index 1 is removed, so the dagger alef at raw 2 sits on
    // ق. Painting the mark alone would miss the letter the reader sees.
    const slices = buildLetterDisplaySlices('ق\u200B\u0670', [[2, 0.1, 0.2]]);
    expect(slices).toEqual([
      expect.objectContaining({ charIndex: 2, displayStart: 0, displayLength: 2 }),
    ]);
  });

  it('adjusts offsets when display cleaning drops or expands characters', () => {
    // ZWSP at raw index 1 is dropped, shifting the following letter from raw 2 to display 1.
    const withZwsp = buildLetterDisplaySlices('ق\u200Bل', [
      [0, 0, 0.2],
      [2, 0.2, 0.4],
    ]);
    expect(withZwsp.find(slice => slice.charIndex === 2)).toMatchObject({
      displayStart: 1,
      displayLength: 1,
    });

    // ﷲ expands to four display characters (الله).
    const ligature = buildLetterDisplaySlices('\uFDF2', [[0, 0.5, 0.8]]);
    expect(ligature).toEqual([
      expect.objectContaining({ charIndex: 0, displayStart: 0, displayLength: 4 }),
    ]);

    // A dropped private-use mark must not shift the timed letter after it.
    const withPua = buildLetterDisplaySlices('ق\uE000ل', [
      [0, 0, 0.2],
      [2, 0.2, 0.4],
    ]);
    expect(withPua.find(slice => slice.charIndex === 2)).toMatchObject({
      displayStart: 1,
      displayLength: 1,
    });
  });
});
