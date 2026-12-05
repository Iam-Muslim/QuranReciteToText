import { describe, it, expect, beforeEach } from 'vitest';
import { getCanonicalAyahWords, resolveWordDomTarget, wordDomKey } from '../mushafHighlight';
import { buildWordLetterSpans, getTimedLetterChips } from '../arabicText';
import { projectStore } from '../projectStore';
import type { AlignedWord, AyahItem } from '../../types/aligner';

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
