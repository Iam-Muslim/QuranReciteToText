import { describe, expect, it } from 'vitest';
import {
  WORD_TOO_LONG_RATIO,
  auditSurah,
  deriveMillisecondsPerPhoneme,
  referencePhonemeTokens,
} from '../auditorEngine';
import type { AlignedWord, SurahItem } from '../../types/aligner';

function word(
  location: string,
  start: number,
  end: number,
  tokens: string[],
  ref = 'بِسمِ'
): AlignedWord {
  const step = (end - start) / tokens.length;
  return {
    word: ref,
    location,
    ref,
    start,
    end,
    phonemes: tokens.map((phoneme, index) => ({
      phoneme,
      start: start + index * step,
      end: start + (index + 1) * step,
    })),
  };
}

function plain(location: string, start: number): AlignedWord {
  return word(location, start, start + 0.6, ['بِ', 'س', 'مِ']);
}

function surahWithWords(words: AlignedWord[]): SurahItem {
  return {
    surah_number: 1,
    surah_name_arabic: 'x',
    surah_name_english: 'x',
    status: 'aligned',
    ayahs: [{
      ayah: 1,
      start: words.length > 0 ? words[0].start : 0,
      end: words.length > 0 ? words[words.length - 1].end : 0,
      segments: [{
        segment: 1,
        start: words.length > 0 ? words[0].start : 0,
        end: words.length > 0 ? words[words.length - 1].end : 0,
        words,
      }],
    }],
  };
}

describe('tempo and timing thresholds', () => {
  it('counts reference phonemes like the app tokenizer', () => {
    expect(referencePhonemeTokens('بِسمِ')).toHaveLength(3);
    expect(referencePhonemeTokens('عَممممَ')).toHaveLength(2);
    expect(referencePhonemeTokens('ممممَ')).toHaveLength(1);
    expect(referencePhonemeTokens('بِبَسِمِ')).toHaveLength(3);
  });

  it('derives median ms per weighted phoneme, odd count', () => {
    const surah = surahWithWords([
      plain('1:1:1', 0),
      plain('1:1:2', 0.6),
      plain('1:1:3', 1.2),
    ]);
    expect(deriveMillisecondsPerPhoneme(surah)).toBeCloseTo(200, 6);
  });

  it('weights repeated-base hold tokens instead of counting them flat', () => {
    const held = word('1:1:1', 0, 0.7, ['بِ', 'اا', 'مِ'], 'بِاامِ');
    expect(deriveMillisecondsPerPhoneme(surahWithWords([held]))).toBeCloseTo(200, 6);
  });

  it('derives median ms per weighted phoneme, even count', () => {
    const surah = surahWithWords([
      plain('1:1:1', 0),
      word('1:1:2', 1.2, 2.0, ['بِ', 'س', 'مِ']),
    ]);
    expect(deriveMillisecondsPerPhoneme(surah)).toBeCloseTo((200 + 266.6666667) / 2, 3);
  });

  it('skips words without usable duration or phonemes', () => {
    const surah = surahWithWords([
      plain('1:1:1', 0),
      plain('1:1:2', 0.6),
      word('1:1:3', 1.2, 1.2, ['بِ', 'س', 'مِ']),
    ]);
    expect(deriveMillisecondsPerPhoneme(surah)).toBeCloseTo(200, 6);
  });

  it('uses a strict word_too_long boundary at 1.8x', () => {
    const atBoundary = surahWithWords([
      plain('1:1:91', 0),
      plain('1:1:92', 0.6),
      plain('1:1:93', 1.2),
      plain('1:1:94', 1.8),
      plain('1:1:95', 2.4),
      word('1:1:1', 3.0, 3.0 + WORD_TOO_LONG_RATIO * 0.6, ['بِ', 'س', 'مِ']),
    ]);
    const aboveBoundary = surahWithWords([
      plain('1:1:91', 0),
      plain('1:1:92', 0.6),
      plain('1:1:93', 1.2),
      plain('1:1:94', 1.8),
      plain('1:1:95', 2.4),
      word('1:1:1', 3.0, 3.0 + (WORD_TOO_LONG_RATIO + 0.05) * 0.6, ['بِ', 'س', 'مِ']),
    ]);

    expect(auditSurah(atBoundary, new Set()).some((issue) => issue.type === 'word_too_long')).toBe(false);
    expect(auditSurah(aboveBoundary, new Set()).some((issue) => issue.type === 'word_too_long')).toBe(true);
  });

  it('does not mutate the surah while deriving tempo', () => {
    const surah = surahWithWords([plain('1:1:1', 0), plain('1:1:2', 0.6)]);
    const before = JSON.stringify(surah);
    deriveMillisecondsPerPhoneme(surah);
    auditSurah(surah, new Set());

    expect(JSON.stringify(surah)).toBe(before);
  });
});
