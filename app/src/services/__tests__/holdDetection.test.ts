import { describe, expect, it } from 'vitest';
import {
  analyzeHolds,
  hasAnyHold,
  phonemeHoldWeight,
  tokenBaseRun,
  weightedPhonemeCount,
} from '../holdDetection';

const phonemes = (tokens: string[]) => tokens.map((phoneme) => ({ phoneme }));

describe('holdDetection', () => {
  it('detects Shadda from Uthmani shadda mark', () => {
    const evidence = analyzeHolds('بّ', 'بِبِ', phonemes(['بِ', 'بِ']));
    expect(evidence.kinds).toContain('shadda');
    expect(hasAnyHold(evidence)).toBe(true);
  });

  it('detects Shadda from doubled base phoneme token', () => {
    const evidence = analyzeHolds('ب', 'بِبِ', phonemes(['ببَ']));
    expect(evidence.kinds).toContain('shadda');
  });

  it('detects Ghunna tokens from tokens.txt', () => {
    expect(analyzeHolds('', '', phonemes(['نؙ'])).kinds).toContain('ghunna');
    expect(analyzeHolds('', '', phonemes(['نۜ'])).kinds).toContain('ghunna');
    expect(analyzeHolds('', '', phonemes(['نن'])).kinds).toContain('ghunna');
    expect(analyzeHolds('', '', phonemes(['ں'])).kinds).toContain('ghunna');
    expect(analyzeHolds('', '', phonemes(['ںںں'])).kinds).toContain('ghunna');
    expect(analyzeHolds('', '', phonemes(['۾'])).kinds).toContain('ghunna');
    expect(analyzeHolds('', '', phonemes(['۾۾۾'])).kinds).toContain('ghunna');
    expect(analyzeHolds('', '', phonemes(['مم'])).kinds).toContain('ghunna');
    expect(analyzeHolds('', '', phonemes(['ممم'])).kinds).toContain('ghunna');
    expect(analyzeHolds('', '', phonemes(['ااۜ'])).kinds).toContain('ghunna');
  });

  it('detects Ghunna shadda on noon/meem', () => {
    expect(analyzeHolds('نّ', '', phonemes(['نن'])).kinds).toContain('ghunna');
    expect(analyzeHolds('مّ', '', phonemes(['مم'])).kinds).toContain('ghunna');
  });

  it('detects Madd repeated base tokens from tokens.txt', () => {
    expect(analyzeHolds('', '', phonemes(['اا'])).kinds).toContain('madd');
    expect(analyzeHolds('', '', phonemes(['اااا'])).kinds).toContain('madd');
    expect(analyzeHolds('', '', phonemes(['اااااا'])).kinds).toContain('madd');
    expect(analyzeHolds('', '', phonemes(['ممممَ'])).kinds).toContain('madd');
    expect(analyzeHolds('', '', phonemes(['مممم'])).kinds).toContain('madd');
    expect(analyzeHolds('', '', phonemes(['نننن'])).kinds).toContain('madd');
    expect(analyzeHolds('', '', phonemes(['ووو'])).kinds).toContain('madd');
    expect(analyzeHolds('', '', phonemes(['ۥۥۥۥ'])).kinds).toContain('madd');
    expect(analyzeHolds('', '', phonemes(['ۦۦۦۦ'])).kinds).toContain('madd');
    expect(analyzeHolds('', '', phonemes(['ييي'])).kinds).toContain('madd');
    expect(analyzeHolds('', '', phonemes(['ںںں'])).kinds).toContain('madd');
    expect(analyzeHolds('', '', phonemes(['۾۾۾'])).kinds).toContain('madd');
  });

  it('detects Madd marks in raw word/ref without inferring silence', () => {
    expect(analyzeHolds('هٓ', '', phonemes(['ه'])).kinds).toContain('madd');
    expect(analyzeHolds('اٰ', '', phonemes(['ا'])).kinds).toContain('madd');
  });

  it('returns no holds when no token evidence exists', () => {
    const evidence = analyzeHolds('بِسمِ', 'بِسمِ', phonemes(['بِ', 'س', 'مِ']));
    expect(evidence.kinds).toEqual([]);
    expect(hasAnyHold(evidence)).toBe(false);
  });

  it('counts the longest repeated base run inside a token', () => {
    expect(tokenBaseRun('بِ')).toBe(1);
    expect(tokenBaseRun('اا')).toBe(2);
    expect(tokenBaseRun('ںںں')).toBe(3);
    expect(tokenBaseRun('ۥۥۥۥ')).toBe(4);
    expect(tokenBaseRun('للَ')).toBe(2);
    expect(tokenBaseRun('ۦۦۦۦۦۦ')).toBe(6);
    expect(tokenBaseRun('بِس')).toBe(1);
  });

  it('turns repeated base runs into duration weights', () => {
    expect(phonemeHoldWeight('بِ')).toBe(1);
    expect(phonemeHoldWeight('اا')).toBe(1.5);
    expect(phonemeHoldWeight('ںںں')).toBe(2);
    expect(phonemeHoldWeight('ۥۥۥۥ')).toBe(2.5);
    expect(phonemeHoldWeight('اااااا')).toBe(3.5);
  });

  it('sums weighted phoneme counts', () => {
    expect(weightedPhonemeCount(undefined)).toBe(0);
    expect(weightedPhonemeCount([])).toBe(0);
    expect(weightedPhonemeCount(phonemes(['بِ', 'س', 'مِ']))).toBe(3);
    expect(weightedPhonemeCount(phonemes(['بِ', 'اا', 'مِ']))).toBe(3.5);
    expect(weightedPhonemeCount(phonemes(['يَ', 'اا', 'سِ', 'ۦۦۦۦۦۦ', 'ن']))).toBe(8);
  });
});
