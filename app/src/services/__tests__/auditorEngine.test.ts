import { describe, expect, it } from 'vitest';
import {
  ISSUE_PRIORITY,
  PHONEME_GAP_SECONDS,
  PHONEME_MISMATCH_STRONG_EDITS,
  TERMINAL_MISMATCH_MIN_RATIO,
  WORD_TOO_LONG_RATIO,
  attachedBaseSequence,
  auditSurah,
  canonicalWordIndices,
  editDistance,
  phonemeBase,
  phonemeMatchRatio,
  referenceBaseSequence,
  referencePhonemeTokens,
} from '../auditorEngine';
import type { AlignedWord, SurahItem } from '../../types/aligner';

interface WordOptions {
  ref?: string;
  score?: number;
  times?: Array<[number, number]>;
}

function makeWord(
  location: string,
  start: number,
  end: number,
  tokens: string[],
  options: WordOptions = {}
): AlignedWord {
  const ref = options.ref ?? 'بِسمِ';
  const times = options.times;
  const step = (end - start) / tokens.length;
  return {
    word: ref,
    location,
    ref,
    start,
    end,
    score: options.score,
    phonemes: tokens.map((phoneme, index) => ({
      phoneme,
      start: times ? times[index][0] : start + index * step,
      end: times ? times[index][1] : start + (index + 1) * step,
    })),
  };
}

function plain(location: string, start: number): AlignedWord {
  return makeWord(location, start, start + 0.6, ['بِ', 'س', 'مِ']);
}

function surahFromSegments(segments: AlignedWord[][], matchedRef?: string): SurahItem {
  const all = segments.flat();
  const start = all.length > 0 ? Math.min(...all.map((word) => word.start)) : 0;
  const end = all.length > 0 ? Math.max(...all.map((word) => word.end)) : 0;
  return {
    surah_number: 1,
    surah_name_arabic: 'الفاتحة',
    surah_name_english: 'Al-Fatihah',
    status: 'aligned',
    ayahs: [{
      ayah: 1,
      start,
      end,
      matched_ref: matchedRef,
      segments: segments.map((words, index) => ({
        segment: index + 1,
        start: words.length > 0 ? words[0].start : start,
        end: words.length > 0 ? words[words.length - 1].end : end,
        words,
      })),
    }],
  };
}

function baselineThen(target: AlignedWord): SurahItem {
  const words = [
    plain('1:1:91', 0),
    plain('1:1:92', 0.6),
    plain('1:1:93', 1.2),
    plain('1:1:94', 1.8),
    plain('1:1:95', 2.4),
    target,
  ];
  return surahFromSegments([words]);
}

const issueTypes = (surah: SurahItem): string[] =>
  auditSurah(surah, new Set<string>()).map((issue) => issue.type);

describe('auditorEngine', () => {
  it('tokenizes canonical reference phonemes and base sequences', () => {
    expect(referencePhonemeTokens('عَممممَ')).toEqual(['عَ', 'ممممَ']);
    expect(phonemeBase('ممممَ')).toBe('م');
    expect(phonemeBase('ۦۦ')).toBe('ي');
    expect(phonemeBase('ً')).toBeNull();
    expect(referenceBaseSequence('عَممممَ')).toEqual(['ع', 'م']);
    expect(attachedBaseSequence([{ phoneme: 'عَ' }, { phoneme: 'ممممَ' }, { phoneme: 'مَ' }])).toEqual(['ع', 'م']);
    expect(editDistance(['ب', 'س', 'م'], ['ل', 'س', 'م'])).toBe(1);
    expect(phonemeMatchRatio(['ب'], ['ب', 'س', 'م'])).toBeCloseTo(1 / 3, 6);
  });

  it('reads canonical word range from matched_ref only', () => {
    expect(canonicalWordIndices('78:7:1-78:7:2', 78, 7)).toEqual([1, 2]);
    expect(canonicalWordIndices('78:7:1-78:8:2', 78, 7)).toBeNull();
    expect(canonicalWordIndices(undefined, 78, 7)).toBeNull();
  });

  it('orders missing words first', () => {
    const words = [
      makeWord('1:1:1', 0, 0.6, ['بِ', 'س', 'مِ']),
      makeWord('1:1:2', 0.6, 1.2, ['بِ', 'س', 'مِ']),
      makeWord('1:1:3', 1.2, 1.8, ['بِ', 'س', 'مِ']),
      makeWord('1:1:4', 1.8, 2.4, ['بِ', 'س', 'مِ']),
      makeWord('1:1:5', 2.4, 3.0, ['بِ', 'س', 'مِ']),
    ];
    const surah = surahFromSegments([words], '1:1:1-1:1:6');
    const issues = auditSurah(surah, new Set<string>());

    expect(ISSUE_PRIORITY.missing_word).toBe(0);
    expect(issues[0].type).toBe('missing_word');
    expect(issues[0].location).toBe('1:1:6');
    expect(issues[0].severity).toBe('critical');
  });

  it('flags a segment-final word that is too long', () => {
    const target = makeWord('1:1:1', 3.0, 4.2, ['بِ', 'س', 'مِ']);
    const issues = auditSurah(baselineThen(target), new Set<string>());
    const issue = issues.find((entry) => entry.type === 'word_too_long');

    expect(issue?.severity).toBe('critical');
    expect(issue?.timing?.duration_ratio).toBeGreaterThan(WORD_TOO_LONG_RATIO);
  });

  it('does not flag a long word that is not segment-final', () => {
    const longFirst = makeWord('1:1:1', 0, 1.2, ['بِ', 'س', 'مِ']);
    const words = [
      longFirst,
      makeWord('1:1:2', 1.2, 1.8, ['بِ', 'س', 'مِ']),
      makeWord('1:1:3', 1.8, 2.4, ['بِ', 'س', 'مِ']),
      makeWord('1:1:4', 2.4, 3.0, ['بِ', 'س', 'مِ']),
      makeWord('1:1:5', 3.0, 3.6, ['بِ', 'س', 'مِ']),
      makeWord('1:1:6', 3.6, 4.2, ['بِ', 'س', 'مِ']),
    ];

    expect(issueTypes(surahFromSegments([words]))).not.toContain('word_too_long');
  });

  it('uses hold weighting instead of a binary exemption', () => {
    const held = makeWord('1:1:1', 3.0, 4.0, ['بِ', 'اا', 'مِ'], { ref: 'بِاامِ' });
    expect(issueTypes(baselineThen(held))).not.toContain('word_too_long');

    const plainLong = makeWord('1:1:1', 3.0, 4.0, ['بِ', 'س', 'مِ']);
    expect(issueTypes(baselineThen(plainLong))).toContain('word_too_long');
  });

  it('uses a strict word_too_long boundary', () => {
    const atBoundary = makeWord('1:1:1', 3.0, 3.9, ['بِ', 'س', 'مِ']);
    const aboveBoundary = makeWord('1:1:1', 3.0, 3.91, ['بِ', 'س', 'مِ']);

    expect(issueTypes(baselineThen(atBoundary))).not.toContain('word_too_long');
    expect(issueTypes(baselineThen(aboveBoundary))).toContain('word_too_long');
  });

  it('flags a terminal phoneme mismatch on a stretched final word', () => {
    const target = makeWord('1:1:1', 3.0, 3.56, ['بِ', 'س']);
    const issue = auditSurah(baselineThen(target), new Set<string>())
      .find((entry) => entry.type === 'phoneme_mismatch');

    expect(issue?.severity).toBe('warning');
    expect(issue?.phoneme_mismatch?.edit_distance).toBe(1);
    expect(issue?.phoneme_mismatch?.reference).toBe('بسم');
    expect(issue?.phoneme_mismatch?.attached).toBe('بس');
    expect(TERMINAL_MISMATCH_MIN_RATIO).toBe(1.3);
  });

  it('flags a strong mismatch even when the word is not segment-final', () => {
    const mismatch = makeWord('1:1:1', 0, 0.6, ['لِ', 'رِ', 'نِ']);
    const words = [
      mismatch,
      plain('1:1:2', 0.6),
      plain('1:1:3', 1.2),
      plain('1:1:4', 1.8),
      plain('1:1:5', 2.4),
    ];
    const issue = auditSurah(surahFromSegments([words]), new Set<string>())
      .find((entry) => entry.type === 'phoneme_mismatch');

    expect(issue?.phoneme_mismatch?.edit_distance).toBe(PHONEME_MISMATCH_STRONG_EDITS);
  });

  it('does not flag a normal word for mild mismatch or low score', () => {
    const short = makeWord('1:1:1', 0, 0.2, ['بِ'], { score: 0.01 });
    const words = [
      short,
      plain('1:1:2', 0.2),
      plain('1:1:3', 0.8),
      plain('1:1:4', 1.4),
      plain('1:1:5', 2.0),
      plain('1:1:6', 2.6),
    ];

    expect(auditSurah(surahFromSegments([words]), new Set<string>())).toEqual([]);
  });

  it('detects a silence gap between phonemes inside a word', () => {
    const target = makeWord('1:1:1', 3.0, 3.88, ['بِ', 'س', 'مِ'], {
      times: [[3.0, 3.2], [3.2, 3.38], [3.68, 3.88]],
    });
    const issue = auditSurah(baselineThen(target), new Set<string>())
      .find((entry) => entry.type === 'phoneme_gap');

    expect(issue?.severity).toBe('warning');
    expect(issue?.phoneme_gap?.gap_seconds).toBeCloseTo(0.3, 6);
    expect(issue?.phoneme_gap?.threshold).toBe(PHONEME_GAP_SECONDS);
  });

  it('reports a segment that ends before the intro', () => {
    const early = makeWord('1:22:1', 0, 0.6, ['بِ', 'س', 'مِ']);
    const late = makeWord('1:1:1', 6, 6.6, ['بِ', 'س', 'مِ']);
    const surah: SurahItem = {
      surah_number: 1,
      surah_name_arabic: 'الفاتحة',
      surah_name_english: 'Al-Fatihah',
      status: 'aligned',
      intro: { text: '', start: 5, end: 5.5 },
      ayahs: [
        { ayah: 22, start: 0, end: 0.6, segments: [{ segment: 1, start: 0, end: 0.6, words: [early] }] },
        { ayah: 1, start: 6, end: 6.6, segments: [{ segment: 1, start: 6, end: 6.6, words: [late] }] },
      ],
    };

    const issues = auditSurah(surah, new Set<string>());
    expect(issues.some((issue) => issue.type === 'extra_segment' && issue.location === '1:22:1')).toBe(true);
  });

  it('does not report a pre-intro fragment as missing words', () => {
    const fragment = makeWord('1:24:1', 0, 1.2, ['بِ', 'س', 'مِ']);
    const real = [
      makeWord('1:24:1', 6.0, 6.6, ['بِ', 'س', 'مِ']),
      makeWord('1:24:2', 6.6, 7.2, ['بِ', 'س', 'مِ']),
      makeWord('1:24:3', 7.2, 7.8, ['بِ', 'س', 'مِ']),
    ];
    const surah: SurahItem = {
      surah_number: 1,
      surah_name_arabic: 'الفاتحة',
      surah_name_english: 'Al-Fatihah',
      status: 'aligned',
      intro: { text: '', start: 5, end: 5.5 },
      ayahs: [
        {
          ayah: 24,
          start: 0,
          end: 1.2,
          matched_ref: '1:24:1-1:24:3',
          segments: [{ segment: 1, start: 0, end: 1.2, words: [fragment] }],
        },
        {
          ayah: 24,
          start: 6.0,
          end: 7.8,
          matched_ref: '1:24:1-1:24:3',
          segments: [{ segment: 1, start: 6.0, end: 7.8, words: real }],
        },
      ],
    };

    const issues = auditSurah(surah, new Set<string>());
    expect(issues.some((issue) => issue.type === 'missing_word')).toBe(false);
    expect(issues.some((issue) => issue.type === 'word_too_long')).toBe(false);
    expect(issues.some((issue) => issue.type === 'extra_segment' && issue.location === '1:24:1')).toBe(true);
  });

  it('honours explicit verification ids', () => {
    const words = [
      makeWord('1:1:1', 0, 0.6, ['بِ', 'س', 'مِ']),
      makeWord('1:1:2', 0.6, 1.2, ['بِ', 'س', 'مِ']),
      makeWord('1:1:3', 1.2, 1.8, ['بِ', 'س', 'مِ']),
      makeWord('1:1:4', 1.8, 2.4, ['بِ', 'س', 'مِ']),
      makeWord('1:1:5', 2.4, 3.0, ['بِ', 'س', 'مِ']),
    ];
    const surah = surahFromSegments([words], '1:1:1-1:1:6');
    const id = 'missing_word_1:1:6';

    expect(auditSurah(surah, new Set([id])).find((issue) => issue.id === id)?.resolved).toBe(true);
  });

  it('never mutates the surah', () => {
    const target = makeWord('1:1:1', 3.0, 4.2, ['بِ', 'س', 'مِ']);
    const surah = baselineThen(target);
    const before = JSON.stringify(surah);
    auditSurah(surah, new Set<string>());

    expect(JSON.stringify(surah)).toBe(before);
  });

  it('is deterministic', () => {
    const target = makeWord('1:1:1', 3.0, 4.2, ['بِ', 'س', 'مِ']);
    const surah = baselineThen(target);
    const first = auditSurah(surah, new Set<string>());
    const second = auditSurah(surah, new Set<string>());

    expect(second).toEqual(first);
  });

  it('removes noisy checks from the issue vocabulary', () => {
    const forbidden = ['word_too_short', 'low_score', 'low_coverage'];
    for (const type of forbidden) {
      expect(Object.keys(ISSUE_PRIORITY)).not.toContain(type);
    }
  });
});
