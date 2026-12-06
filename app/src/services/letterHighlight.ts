import type { LetterTimingTuple } from '../types/aligner';
import { buildWordLetterSpans, toDisplayArabic } from './arabicText';

/**
 * CSS Custom Highlight name used for Uthmani letter karaoke. The matching
 * `::highlight()` rule lives in the global stylesheet so it can be themed.
 */
export const LETTER_HIGHLIGHT_NAME = 'quran-letter-current';

export interface LetterDisplaySlice {
  /** Raw Uthmani char index the timing entry starts at. */
  charIndex: number;
  start: number;
  end: number;
  /**
   * Offset of the painted slice in the display-cleaned word text node. A timed
   * combining mark paints its whole visual cluster, so this can start before
   * `charIndex`.
   */
  displayStart: number;
  /** UTF-16 length of the painted slice in the display-cleaned word. */
  displayLength: number;
}

/** Feature check kept cheap; the result cannot change during a session. */
let highlightSupport: boolean | null = null;

export function supportsLetterHighlight(): boolean {
  if (highlightSupport !== null) return highlightSupport;
  highlightSupport = false;
  try {
    highlightSupport =
      typeof CSS !== 'undefined' &&
      typeof Highlight !== 'undefined' &&
      typeof Highlight.prototype.add === 'function' &&
      Boolean(CSS.highlights);
  } catch (error) {
    console.warn('Could not check CSS Custom Highlight support:', error);
  }
  return highlightSupport;
}

const COMBINING_MARK_RE = /\p{M}/u;
const TATWEEL = '\u0640';

/**
 * A timing entry may point at a zero-width combining mark (the dagger alef in
 * الكافرون is one). Coloring that mark alone leaves the base letter untouched,
 * so walk back over the marks and tatweel that share its glyph cluster.
 */
function visualClusterStart(rawWord: string, charIndex: number): number {
  if (!COMBINING_MARK_RE.test(rawWord[charIndex] ?? '')) return charIndex;
  let start = charIndex;
  while (start > 0) {
    const previous = rawWord[start - 1];
    const invisible = toDisplayArabic(previous).length === 0;
    if (previous !== TATWEEL && !COMBINING_MARK_RE.test(previous) && !invisible) break;
    start--;
  }
  // The loop stops on the first base letter; include it. A mark with no base
  // at the start of the word keeps its own position.
  return start > 0 ? start - 1 : 0;
}

/**
 * Maps raw letter timing indices to offsets in the display text. Cleaning can
 * drop characters (PUA marks) or expand them (ligatures), so raw indices are
 * not display offsets. Only timed, visible slices are returned.
 */
export function buildLetterDisplaySlices(
  rawWord: string,
  letters?: ReadonlyArray<LetterTimingTuple>,
): LetterDisplaySlice[] {
  if (!rawWord || !Array.isArray(letters) || letters.length === 0) return [];

  // Display offset at every raw boundary. Cleaning is character-local, so the
  // sum of cleaned character lengths is exactly the rendered text length.
  const displayOffsets: number[] = new Array(rawWord.length + 1);
  let displayOffset = 0;
  for (let i = 0; i < rawWord.length; i++) {
    displayOffsets[i] = displayOffset;
    displayOffset += toDisplayArabic(rawWord[i]).length;
  }
  displayOffsets[rawWord.length] = displayOffset;

  const spans = buildWordLetterSpans(rawWord, letters);
  const slices: LetterDisplaySlice[] = [];
  for (let i = 0; i < spans.length; i++) {
    const span = spans[i];
    if (span.start === null || span.end === null) continue;
    const rawEnd = i + 1 < spans.length ? spans[i + 1].charIndex : rawWord.length;
    const displayStart = displayOffsets[visualClusterStart(rawWord, span.charIndex)];
    const displayLength = displayOffsets[rawEnd] - displayStart;
    if (displayLength <= 0) continue;
    slices.push({
      charIndex: span.charIndex,
      start: span.start,
      end: span.end,
      displayStart,
      displayLength,
    });
  }
  return slices;
}

/**
 * Returns the text node that holds the rendered word. The phoneme and letter
 * inspectors nest the Arabic text next to their timed chips; every other view
 * puts the text directly in the word element.
 */
export function findWordTextNode(root: HTMLElement | null): Text | null {
  if (!root || typeof document === 'undefined') return null;
  const host = root.querySelector<HTMLElement>('.ph-word-text, .lt-word-text') ?? root;
  const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
  let node = walker.nextNode();
  while (node && !node.textContent?.trim()) node = walker.nextNode();
  return node instanceof Text ? node : null;
}

/**
 * Paints one range with the CSS Custom Highlight API. Returns false when the
 * range cannot be painted (unsupported browser, empty slice, stale node).
 */
export function paintLetterHighlight(node: Text, start: number, length: number): boolean {
  if (!supportsLetterHighlight() || length <= 0) return false;
  if (!node.isConnected || start < 0 || start + length > node.length) return false;

  try {
    let highlight = CSS.highlights.get(LETTER_HIGHLIGHT_NAME);
    if (!highlight) {
      highlight = new Highlight();
      CSS.highlights.set(LETTER_HIGHLIGHT_NAME, highlight);
    }
    const range = document.createRange();
    range.setStart(node, start);
    range.setEnd(node, start + length);
    highlight.clear();
    highlight.add(range);
    return true;
  } catch (error) {
    console.warn('Could not paint Uthmani letter highlight:', error);
    return false;
  }
}

/** Removes the registered highlight so no stale range can outlive the view. */
export function clearLetterHighlight(): void {
  if (!supportsLetterHighlight()) return;
  CSS.highlights.delete(LETTER_HIGHLIGHT_NAME);
}
