import type { AlignedWord, AyahItem, StudioViewMode } from '../types/aligner';

export type WordDomTarget =
  | { kind: 'id'; value: string }
  | { kind: 'phAttr'; value: string };

/**
 * Per-occurrence DOM key used in views that render every segment occurrence
 * separately (e.g. phoneme_inspector), so repeated locations do not collide.
 */
export function wordDomKey(word: { location: string; start: number }): string {
  return `${word.location}#${word.start.toFixed(3)}`;
}

/**
 * Returns canonical Mushaf words for an ayah (one entry per `location`),
 * sorted by word index within the ayah.
 */
export function getCanonicalAyahWords(ayah: AyahItem): AlignedWord[] {
  if (!ayah.segments || ayah.segments.length === 0) return [];
  const wordMap = new Map<string, AlignedWord>();
  for (const seg of ayah.segments) {
    for (const w of seg.words || []) {
      if (!wordMap.has(w.location)) {
        wordMap.set(w.location, w);
      }
    }
  }
  return Array.from(wordMap.values()).sort((a, b) => {
    const partsA = a.location.split(':');
    const partsB = b.location.split(':');
    const idxA = parseInt(partsA[2] || '0', 10);
    const idxB = parseInt(partsB[2] || '0', 10);
    return idxA - idxB;
  });
}

/**
 * Resolves the DOM element target for highlighting/scrolling a word in the given view.
 * Canonical Mushaf views render one span per `location`, so repeated occurrences
 * resolve to that same canonical span; phoneme_inspector resolves per occurrence.
 */
export function resolveWordDomTarget(
  mode: StudioViewMode,
  word: { location: string; start: number },
): WordDomTarget | null {
  if (mode === 'mushaf_page') {
    return { kind: 'id', value: `word_el_${word.location}` };
  }
  if (mode === 'ayah_studio') {
    return { kind: 'id', value: `verse_word_el_${word.location}` };
  }
  if (mode === 'phoneme_inspector' || mode === 'letter_inspector') {
    return { kind: 'phAttr', value: wordDomKey(word) };
  }
  return null;
}
