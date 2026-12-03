import { afterEach, describe, expect, it } from 'vitest';
import { Quran, Verse, Word } from '../Quran';
import {
  ISSUE_PRIORITY,
  PHONEME_GAP_SECONDS,
  PHONEME_MISMATCH_MIN_COST,
  PHONEME_MISMATCH_MIN_RATIO,
  attachedBaseSequence,
  auditSurah,
  canonicalWordIndices,
  editDistance,
  phonemeBase,
  phonemeMatchRatio,
  phoneticSubstitutionCost,
  referenceBaseSequence,
  referencePhonemeTokens,
  setCanonicalPhonemeMap,
  weightedPhonemeDistance,
} from '../auditorEngine';
import type { AlignedWord, SurahItem } from '../../types/aligner';

interface WordOptions {
  wordText?: string;
  ref?: string;
  omitRef?: boolean;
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
  const ref = options.omitRef ? undefined : (options.ref ?? 'بِسمِ');
  const times = options.times;
  const step = (end - start) / tokens.length;
  return {
    word: options.wordText ?? ref ?? 'بِسْمِ',
    location,
    ...(ref !== undefined ? { ref } : {}),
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

function surahFromSegments(segments: AlignedWord[][], matchedRef?: string, surahNumber = 1): SurahItem {
  const all = segments.flat();
  const start = all.length > 0 ? Math.min(...all.map((word) => word.start)) : 0;
  const end = all.length > 0 ? Math.max(...all.map((word) => word.end)) : 0;
  return {
    surah_number: surahNumber,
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

describe('auditorEngine', () => {
  afterEach(() => {
    setCanonicalPhonemeMap(null);
  });

  it('tokenizes canonical reference phonemes and base sequences', () => {
    expect(referencePhonemeTokens('عَممممَ')).toEqual(['عَ', 'ممممَ']);
    expect(phonemeBase('ممممَ')).toBe('م');
    expect(phonemeBase('ۦۦ')).toBe('ي');
    expect(phonemeBase('ً')).toBeNull();
    expect(referenceBaseSequence('عَممممَ')).toEqual(['ع', 'م']);
    expect(attachedBaseSequence([{ phoneme: 'عَ' }, { phoneme: 'ممممَ' }, { phoneme: 'مَ' }])).toEqual(['ع', 'م']);
    expect(editDistance(['ب', 'س', 'م'], ['ل', 'س', 'م'])).toBe(1);
    expect(phonemeMatchRatio('بِسمِ', 'بِسمِ')).toBe(1);
  });

  it('implements exact phonetics.py substitution rules and repeat holds with zero false cost', () => {
    // Hamza variants + equiv Quranic glyphs + harakat/sukoon
    expect(phoneticSubstitutionCost('ء'.codePointAt(0)!, 'أ'.codePointAt(0)!)).toBe(0);
    expect(phoneticSubstitutionCost('ن'.codePointAt(0)!, 'ں'.codePointAt(0)!)).toBe(0);
    expect(phoneticSubstitutionCost('ي'.codePointAt(0)!, 'ۦ'.codePointAt(0)!)).toBe(0);
    expect(phoneticSubstitutionCost('ة'.codePointAt(0)!, 'ت'.codePointAt(0)!)).toBe(0);
    expect(phoneticSubstitutionCost('ق'.codePointAt(0)!, 'ك'.codePointAt(0)!)).toBe(0.25);

    // Reciting Madd or Ghunna longer than reference pays 0.0
    expect(weightedPhonemeDistance('ررَحِۦۦۦۦۦۦم', 'ررَحِۦۦم')).toBe(0);
    expect(weightedPhonemeDistance('ممممَاا', 'ممَاا')).toBe(0);
    // Zero-cost tajweed markers & waqf/wasl haraka-sukoon shifts pay 0.0
    expect(weightedPhonemeDistance('ءَلحَمدُ', 'ءَلحَمدْ')).toBe(0);
  });

  it('never emits removed noisy or long-phoneme checks', () => {
    const forbidden = ['word_too_long', 'word_too_short', 'low_score', 'low_coverage'];
    for (const type of forbidden) {
      expect(Object.keys(ISSUE_PRIORITY)).not.toContain(type);
    }

    const longPlain = makeWord('1:1:1', 0, 8.5, ['رَ', 'حِ', 'ۦۦۦۦ', 'مِ'], { ref: 'ررَحِۦۦۦۦم' });
    const surah = surahFromSegments([[longPlain, plain('1:1:2', 8.5), plain('1:1:3', 9.1)]]);
    expect(auditSurah(surah, new Set())).toEqual([]);
  });

  it('does not falsely flag Uthmani script when word.ref is omitted and no canonical map is loaded', () => {
    const rahman = makeWord(
      '1:1:3',
      1.0,
      2.2,
      ['ررَ', 'ح', 'مَ', 'اا', 'نِ'],
      { wordText: 'ٱلرَّحْمَـٰنِ', omitRef: true },
    );
    const surah = surahFromSegments([[rahman]]);
    expect(auditSurah(surah, new Set())).toEqual([]);
  });

  it('uses canonical ordered_quran_phonemes map when word.ref is omitted', () => {
    setCanonicalPhonemeMap({
      '1:1': ['بِسمِ', 'للَااهِ', 'ررَحمَاانِ', 'ررَحِۦۦۦۦم'],
      '67:16': ['ءَءَمِن', 'ممَںںں'],
    });

    // Valid recitation of ٱلرَّحْمَـٰنِ even with omitted word.ref -> 0 issues
    const valid = makeWord('1:1:3', 1.0, 2.2, ['ررَ', 'ح', 'مَ', 'اا', 'نِ'], {
      wordText: 'ٱلرَّحْمَـٰنِ',
      omitRef: true,
    });
    expect(auditSurah(surahFromSegments([[valid]]), new Set())).toEqual([]);

    // Real mismatch like 67:16:2 (`ممَںںں` recited as `ءِننننَهُۥۥ`) -> flagged!
    const broken: AlignedWord = {
      word: 'مَّن',
      location: '67:16:2',
      start: 2.0,
      end: 2.8,
      phonemes: [
        { phoneme: 'ءِ', start: 2.0, end: 2.1 },
        { phoneme: 'ننننَ', start: 2.1, end: 2.5 },
        { phoneme: 'هُۥۥ', start: 2.5, end: 2.8 },
      ],
    };
    const surah67: SurahItem = {
      surah_number: 67,
      surah_name_arabic: 'الملك',
      surah_name_english: 'Al-Mulk',
      status: 'aligned',
      ayahs: [{ ayah: 16, start: 2.0, end: 2.8, segments: [{ segment: 1, start: 2.0, end: 2.8, words: [broken] }] }],
    };
    const issues = auditSurah(surah67, new Set());
    expect(issues).toHaveLength(1);
    expect(issues[0].type).toBe('phoneme_mismatch');
    expect(issues[0].phoneme_mismatch?.edit_distance).toBeGreaterThanOrEqual(PHONEME_MISMATCH_MIN_COST);
    expect(issues[0].phoneme_mismatch?.match_ratio).toBeLessThan(1 - PHONEME_MISMATCH_MIN_RATIO + 0.01);
  });

  it('flags genuine word substitution mismatches like كِلتَ recited as تِلكَ', () => {
    const mismatch = makeWord('18:33:1', 0, 0.7, ['تِ', 'ل', 'كَ'], {
      wordText: 'كِلْتَا',
      ref: 'كِلتَ',
    });
    const issue = auditSurah(surahFromSegments([[mismatch]], undefined, 18), new Set())
      .find((entry) => entry.type === 'phoneme_mismatch');

    expect(issue?.severity).toBe('warning');
    expect(issue?.phoneme_mismatch?.edit_distance).toBe(2);
    expect(issue?.phoneme_mismatch?.reference).toBe('كِلتَ');
    expect(issue?.phoneme_mismatch?.attached).toBe('تِلكَ');
  });

  it('reads canonical word range from matched_ref only and orders missing words first', () => {
    expect(canonicalWordIndices('78:7:1-78:7:2', 78, 7)).toEqual([1, 2]);
    expect(canonicalWordIndices('78:7:1-78:8:2', 78, 7)).toBeNull();
    expect(canonicalWordIndices(undefined, 78, 7)).toBeNull();

    const words = [plain('1:1:1', 0), plain('1:1:2', 0.6), plain('1:1:3', 1.2)];
    const issues = auditSurah(surahFromSegments([words], '1:1:1-1:1:4'), new Set());
    expect(issues[0].type).toBe('missing_word');
    expect(issues[0].location).toBe('1:1:4');
    expect(issues[0].severity).toBe('critical');
  });

  it('detects a silence gap between phonemes inside a word', () => {
    const target = makeWord('1:1:1', 3.0, 4.0, ['بِ', 'س', 'مِ'], {
      times: [[3.0, 3.2], [3.2, 3.4], [3.8, 4.0]],
    });
    const issue = auditSurah(surahFromSegments([[target]]), new Set<string>())
      .find((entry) => entry.type === 'phoneme_gap');

    expect(issue?.severity).toBe('warning');
    expect(issue?.phoneme_gap?.gap_seconds).toBeCloseTo(0.4, 6);
    expect(issue?.phoneme_gap?.threshold).toBe(PHONEME_GAP_SECONDS);
  });

  it('reports pre-intro segments cleanly without false missing_word issues', () => {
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
    expect(issues.some((issue) => issue.type === 'extra_segment' && issue.location === '1:24:1')).toBe(true);
  });

  it('honours explicit verification ids, never mutates surah, and is deterministic', () => {
    const words = [plain('1:1:1', 0), plain('1:1:2', 0.6)];
    const surah = surahFromSegments([words], '1:1:1-1:1:3');
    const before = JSON.stringify(surah);
    const id = 'missing_word_1:1:3';

    const first = auditSurah(surah, new Set([id]));
    const second = auditSurah(surah, new Set([id]));
    expect(first.find((issue) => issue.id === id)?.resolved).toBe(true);
    expect(second).toEqual(first);
    expect(JSON.stringify(surah)).toBe(before);
  });

  it('labels missing_word with the canonical Arabic word and points to the gap timestamp', () => {
    const surah1 = Quran.surahs.find((s) => s.id === 1);
    const prevVerses = surah1?.verses ?? [];
    if (surah1) {
      surah1.verses = [new Verse(1, [new Word('بِسْمِ'), new Word('ٱللَّهِ'), new Word('ٱلرَّحْمَـٰنِ')])];
    }

    try {
      const words = [
        plain('1:1:1', 1.0),
        plain('1:1:3', 4.0),
      ];
      const surah: SurahItem = {
        surah_number: 1,
        surah_name_arabic: 'الفاتحة',
        surah_name_english: 'Al-Fatihah',
        status: 'aligned',
        ayahs: [
          {
            ayah: 1,
            start: 1.0,
            end: 5.0,
            matched_ref: '1:1:1-1:1:3',
            segments: [{ segment: 1, start: 1.0, end: 5.0, words }],
          },
        ],
      };

      const issues = auditSurah(surah, new Set<string>());
      const missing = issues.find((issue) => issue.type === 'missing_word');
      expect(missing).toBeDefined();
      expect(missing?.word).toBe('ٱللَّهِ');
      expect(missing?.timestamp).toBe(2.8);
    } finally {
      if (surah1) surah1.verses = prevVerses;
    }
  });
});
