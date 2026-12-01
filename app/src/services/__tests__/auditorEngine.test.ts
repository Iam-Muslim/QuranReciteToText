import { describe, expect, it } from 'vitest';
import {
  COVERAGE_SHORTFALL_MIN_DEFICIT,
  ISSUE_PRIORITY,
  REFERENCE_MISMATCH_MIN_DISTANCE,
  TIMING_DRIFT_DURATION_RATIO,
  TIMING_DRIFT_LAST_PHONEME_RATIO,
  attachedBaseSequence,
  auditSurah,
  canonicalWordIndices,
  deriveMillisecondsPerPhoneme,
  editDistance,
  phonemeBase,
  referenceBaseSequence,
  referencePhonemeTokens,
} from '../auditorEngine';
import type { AlignedWord, SurahItem } from '../../types/aligner';

function makeWord(
  location: string,
  ref: string,
  phonemes: Array<[string, number, number]>,
  start: number,
  end: number
): AlignedWord {
  return {
    word: ref,
    location,
    ref,
    start,
    end,
    score: 0.1,
    phonemes: phonemes.map(([phoneme, phStart, phEnd]) => ({ phoneme, start: phStart, end: phEnd })),
  };
}

function singleWordSurah(word: AlignedWord): SurahItem {
  return {
    surah_number: 1,
    surah_name_arabic: 'الفاتحة',
    surah_name_english: 'Al-Fatihah',
    status: 'aligned',
    ayahs: [{
      ayah: 1,
      start: word.start,
      end: word.end,
      matched_ref: '1:1:1-1:1:1',
      segments: [{ segment: 1, start: word.start, end: word.end, words: [word] }],
    }],
  };
}

function makeSurah(): SurahItem {
  const healthy = makeWord('1:1:1', 'بِسمِ', [['بِ', 0, 0.2], ['س', 0.2, 0.4], ['مِ', 0.4, 0.6]], 0, 0.6);
  const truncated = makeWord('1:1:2', 'بِسمِ', [['بِ', 1, 1.2], ['س', 1.2, 1.4]], 1, 1.4);
  const wrongFirst = makeWord('1:1:3', 'بِسمِ', [['لِ', 2, 2.2], ['س', 2.2, 2.4], ['مِ', 2.4, 2.6]], 2, 2.6);
  const healthySecondPass = makeWord('1:1:5', 'بِسمِ', [['بِ', 3.5, 3.7], ['س', 3.7, 3.9], ['مِ', 3.9, 4.1]], 3.5, 4.1);
  // Duration 1.1s vs expected 0.6s; final phoneme 0.7s vs 0.2s/phoneme tempo.
  const longDrift = makeWord(
    '1:1:4',
    'بِسمِ',
    [['بِ', 5, 5.2], ['س', 5.2, 5.4], ['مِ', 5.4, 6.1]],
    5,
    6.1
  );

  return {
    surah_number: 1,
    surah_name_arabic: 'الفاتحة',
    surah_name_english: 'Al-Fatihah',
    status: 'aligned',
    ayahs: [{
      ayah: 1,
      start: 0,
      end: 6.1,
      matched_ref: '1:1:1-1:1:6',
      segments: [
        { segment: 1, start: 0, end: 2.6, words: [healthy, truncated, wrongFirst] },
        { segment: 2, start: 3.5, end: 6.1, words: [healthySecondPass, longDrift] },
      ],
    }],
  };
}

describe('auditorEngine', () => {
  it('tokenizes canonical reference phonemes and base sequences', () => {
    expect(referencePhonemeTokens('عَممممَ')).toEqual(['عَ', 'ممممَ']);
    expect(phonemeBase('ممممَ')).toBe('م');
    expect(phonemeBase('ۦۦ')).toBe('ي');
    expect(phonemeBase('ً')).toBeNull();

    expect(referenceBaseSequence('عَممممَ')).toEqual(['ع', 'م']);
    expect(attachedBaseSequence([{ phoneme: 'عَ' }, { phoneme: 'ممممَ' }, { phoneme: 'مَ' }])).toEqual(['ع', 'م']);
    expect(editDistance(['ب', 'س', 'م'], ['ل', 'س', 'م'])).toBe(1);
  });

  it('reads the canonical word range from matched_ref only', () => {
    expect(canonicalWordIndices('78:7:1-78:7:2', 78, 7)).toEqual([1, 2]);
    expect(canonicalWordIndices('78:7:1-78:8:2', 78, 7)).toBeNull();
    expect(canonicalWordIndices(undefined, 78, 7)).toBeNull();
  });

  it('derives the tempo from words with phoneme evidence', () => {
    expect(deriveMillisecondsPerPhoneme(makeSurah())).toBeCloseTo(200, 6);
  });

  it('puts missing words first, then critical drift', () => {
    const issues = auditSurah(makeSurah(), new Set<string>());

    expect(issues.map((issue) => issue.type)).toEqual(['missing_word', 'timing_drift']);
    expect(ISSUE_PRIORITY.missing_word).toBeLessThan(ISSUE_PRIORITY.timing_drift);
    expect(TIMING_DRIFT_DURATION_RATIO).toBe(1.5);
    expect(TIMING_DRIFT_LAST_PHONEME_RATIO).toBe(1.6);

    const missing = issues[0];
    expect(missing.location).toBe('1:1:6');
    expect(missing.severity).toBe('critical');

    const drift = issues[1];
    expect(drift.location).toBe('1:1:4');
    expect(drift.severity).toBe('critical');
    expect(drift.duration).toBe(1.1);
    expect(drift.expected_duration).toBeCloseTo(0.6, 6);
    expect(drift.ms_per_phoneme).toBeCloseTo(200, 6);
    expect(drift.timing_drift?.duration_ratio).toBeCloseTo(1.83, 2);
    expect(drift.timing_drift?.last_phoneme_ratio).toBeCloseTo(3.5, 2);

    // A single missing/shifted phoneme is not enough to report.
    expect(issues.some((issue) => issue.location === '1:1:2')).toBe(false);
    expect(issues.some((issue) => issue.location === '1:1:3')).toBe(false);
  });

  it('does not flag a long word whose final phoneme is not extended', () => {
    const surah = makeSurah();
    surah.ayahs[0].segments[1].words = [
      makeWord(
        '1:1:4',
        'بِسمِ',
        [['بِ', 5, 5.5], ['س', 5.5, 6], ['مِ', 6, 6.1]],
        5,
        6.1
      ),
    ];

    const issues = auditSurah(surah, new Set<string>());
    expect(issues.some((issue) => issue.location === '1:1:4')).toBe(false);
  });

  it('does not flag drift on a word that is not the last word of its segment', () => {
    const surah = makeSurah();
    const segment = surah.ayahs[0].segments[1];
    segment.words.push(makeWord(
      '1:1:7',
      'بِسمِ',
      [['بِ', 6.1, 6.3], ['س', 6.3, 6.5], ['مِ', 6.5, 6.7]],
      6.1,
      6.7
    ));
    segment.end = 6.7;
    surah.ayahs[0].end = 6.7;

    const issues = auditSurah(surah, new Set<string>());
    expect(issues.some((issue) => issue.location === '1:1:4' && issue.type === 'timing_drift')).toBe(false);
  });

  it('reports a coverage shortfall only when two or more phonemes are missing', () => {
    expect(COVERAGE_SHORTFALL_MIN_DEFICIT).toBe(2);

    const word = makeWord('1:1:1', 'بِسمِ', [['بِ', 0, 0.2]], 0, 0.2);
    const issue = auditSurah(singleWordSurah(word), new Set<string>())
      .find((item) => item.type === 'coverage_shortfall');

    expect(issue?.location).toBe('1:1:1');
    expect(issue?.severity).toBe('critical');
    expect(issue?.coverage_shortfall).toEqual({
      attached_phoneme_count: 1,
      reference_phoneme_count: 3,
      deficit: 2,
    });
  });

  it('reports a reference mismatch only when three or more edits are needed', () => {
    expect(REFERENCE_MISMATCH_MIN_DISTANCE).toBe(3);

    const word = makeWord(
      '1:1:1',
      'بِسمِعَ',
      [['لِ', 0, 0.2], ['دِ', 0.2, 0.4], ['نِ', 0.4, 0.6], ['قَ', 0.6, 0.8]],
      0,
      0.8
    );
    const issue = auditSurah(singleWordSurah(word), new Set<string>())
      .find((item) => item.type === 'reference_mismatch');

    expect(issue?.location).toBe('1:1:1');
    expect(issue?.severity).toBe('critical');
    expect(issue?.reference_mismatch?.edit_distance).toBe(4);
    expect(issue?.reference_mismatch?.reference).toBe('بسمع');
    expect(issue?.reference_mismatch?.attached).toBe('لدنق');
  });

  it('reports a segment that ends before the surah intro', () => {
    const early = makeWord('1:22:1', 'بِسمِ', [['بِ', 0, 0.2], ['س', 0.2, 0.4], ['مِ', 0.4, 0.6]], 0, 0.6);
    const late = makeWord('1:1:1', 'بِسمِ', [['بِ', 6, 6.2], ['س', 6.2, 6.4], ['مِ', 6.4, 6.6]], 6, 6.6);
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
    expect(issues.map((issue) => issue.type)).toEqual(['extra_segment']);
    expect(issues[0].location).toBe('1:22:1');
    expect(issues[0].severity).toBe('critical');
  });

  it('honours explicit verification ids', () => {
    const surah = makeSurah();
    const id = 'timing_drift_1:1:4_1';
    const issue = auditSurah(surah, new Set([id])).find((item) => item.id === id);

    expect(issue?.resolved).toBe(true);
  });

  it('skips the timing check when the reference is absent', () => {
    const surah = makeSurah();
    const word = surah.ayahs[0].segments[1].words[1];
    word.ref = '';

    const issues = auditSurah(surah, new Set<string>());
    expect(issues.some((issue) => issue.location === '1:1:4' && issue.type === 'timing_drift')).toBe(false);
  });
});
