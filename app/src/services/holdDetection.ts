/**
 * Token-based hold handling.
 *
 * The token inventory comes from `data/onnx/tokens.txt`. Holds are never
 * inferred from silence, audio, or duration. `tokens.txt` encodes Ghunna,
 * Shadda, and Madd as repeated base letters inside one token (`اا`, `ںںں`,
 * `ۥۥۥۥ`, `للَ`, `ممممَ`), so hold length is modelled as a duration weight
 * instead of a binary exemption.
 */

export type HoldKind = 'ghunna' | 'shadda' | 'madd';

export interface HoldEvidence {
  kinds: HoldKind[];
  tokens: string[];
}

const ARABIC_SHADDA = '\u0651';

/** Tokens present in the aligner vocabulary that explicitly encode Ghunna. */
const GHUNNA_TOKENS = new Set([
  '\u0619', // ؙ
  '\u06DC', // ۜ
  '\u06EA', // ۪
  'نؙ',
  'نۜ',
  'نن',
  'ں',
  'ںںں',
  '۾',
  '۾۾۾',
  'مم',
  'ممم',
  'ااۜ',
]);

/** Canonical base phonemes used by the pipeline; diacritics are ignored. */
const BASE_PHONEMES = new Set([
  'ء', 'ا', 'ب', 'ت', 'ث', 'ج', 'ح', 'خ', 'د', 'ذ', 'ر', 'ز',
  'س', 'ش', 'ص', 'ض', 'ط', 'ظ', 'ع', 'غ', 'ف', 'ق', 'ك', 'ل',
  'م', 'ن', 'ه', 'و', 'ي', 'ٲ', 'ں', 'ۥ', 'ۦ', '۾',
]);

function canonicalBase(char: string): string | null {
  if (!BASE_PHONEMES.has(char)) return null;
  if (char === 'ٲ') return 'ء';
  if (char === 'ں' || char === '۾') return char;
  if (char === 'ۥ') return 'و';
  if (char === 'ۦ') return 'ي';
  return char;
}

/** Longest run of identical canonical base letters inside one token. */
export function tokenBaseRun(token: string): number {
  let previous: string | null = null;
  let run = 0;
  let longest = 0;

  for (const char of token) {
    const base = canonicalBase(char);
    if (base === null) continue;
    if (base === previous) {
      run += 1;
    } else {
      previous = base;
      run = 1;
    }
    if (run > longest) longest = run;
  }

  return longest === 0 ? 1 : longest;
}

/**
 * Duration weight of one attached phoneme token.
 *
 * A plain token weighs 1. Every extra repeated base letter adds half a unit,
 * so `اا` weighs 1.5, `ںںں` weighs 2, and `اااا` weighs 2.5. This keeps a
 * legitimate madd from being reported as a long word while still allowing an
 * over-extended terminal phoneme to cross the threshold.
 */
export function phonemeHoldWeight(token: string): number {
  return 1 + (tokenBaseRun(token) - 1) * 0.5;
}

/** Hold-weighted count of attached phoneme tokens. */
export function weightedPhonemeCount(
  phonemes: ReadonlyArray<{ phoneme: string }> | undefined
): number {
  let total = 0;
  for (const phoneme of phonemes ?? []) total += phonemeHoldWeight(phoneme.phoneme);
  return total;
}

/** True when a raw string contains two identical adjacent base phonemes. */
function hasAdjacentDoubleBase(text: string): boolean {
  let previous: string | null = null;
  for (const char of text) {
    const base = canonicalBase(char);
    if (base === null) continue;
    if (base === previous) return true;
    previous = base;
  }
  return false;
}

function pushUnique(values: HoldKind[], kind: HoldKind) {
  if (!values.includes(kind)) values.push(kind);
}

/**
 * Describes holds only from raw local evidence:
 * - `word` Uthmani text
 * - canonical `ref`
 * - raw attached `phonemes[].phoneme` strings from `tokens.txt`
 *
 * This is descriptive metadata; `word_too_long` uses the duration weights
 * above, not a binary hold exemption.
 */
export function analyzeHolds(
  wordText: string | undefined,
  ref: string | undefined,
  phonemes: ReadonlyArray<{ phoneme: string }> | undefined
): HoldEvidence {
  const sources = [wordText ?? '', ref ?? '', ...(phonemes ?? []).map((phoneme) => phoneme.phoneme)];
  const kinds: HoldKind[] = [];
  const tokens: string[] = [];

  const hasShadda =
    sources.some((text) => text.includes(ARABIC_SHADDA)) ||
    sources.some((text) => hasAdjacentDoubleBase(text));
  if (hasShadda) pushUnique(kinds, 'shadda');

  const hasGhunna = sources.some(
    (text) => GHUNNA_TOKENS.has(text) || [...GHUNNA_TOKENS].some((token) => text.includes(token))
  );
  if (hasGhunna || hasShaddaOnNasal(sources)) pushUnique(kinds, 'ghunna');

  const hasMadd = sources.some((text) => hasAdjacentDoubleBase(text)) || sources.some((text) => hasMaddMark(text));
  if (hasMadd) pushUnique(kinds, 'madd');

  for (const source of sources) {
    if (source.length > 0) tokens.push(source);
  }

  return { kinds, tokens };
}

function hasShaddaOnNasal(sources: readonly string[]): boolean {
  for (const text of sources) {
    if (text.includes('نن') || text.includes('مم') || text.includes('ںں') || text.includes('۾۾')) return true;
    if (text.includes(`ن${ARABIC_SHADDA}`) || text.includes(`م${ARABIC_SHADDA}`)) return true;
  }
  return false;
}

function hasMaddMark(text: string): boolean {
  // Quranic madd marks used in Uthmani text; no inference from silence.
  return /[\u0653\u0670\u06E1\u06ED]/u.test(text);
}

export function hasAnyHold(evidence: HoldEvidence): boolean {
  return evidence.kinds.length > 0;
}
